/**
 * Super-Agent 运行时编排服务（`SuperAgentService`）。
 *
 * 将纯路由引擎（`router.ts`）、SQLite 持久层（`store.ts`）与外部副作用（飞书消息发送、
 * 本机/跨 daemon Worker 投递、Global Router 回合唤醒）解耦为可注入依赖，保证：
 *   1. 默认关闭时零磁盘文件创建、零额外消息拦截；
 *   2. Fast Path（引用回执 / #T-N 标签 / 订阅 Thread）绕过 Global Router 模型，直接投递子 Thread；
 *   3. 跨 daemon 单写者纪律：所有对 `routerAppId` 分区的工单/订阅写入与全局入口发言均由 Router daemon 承担；
 *   4. 半步失败可重试不静默、Handback 有界防死循环、关单/退订中途介入即时生效。
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  SUPERAGENT_LIMITS,
  isExternalAllChatsGroup,
  isFinalOnlyOrigin,
  isGlobalRouterSurface,
  isSuperAgentSubscriptionKind,
  isTicketActiveStatus,
  isTicketBoundToWorker,
  isTicketReusableStatus,
  isUnifiedRouterMode,
  isValidAppId,
  isValidChatId,
  isValidMessageId,
  mapRelayStatusToTicketStatus,
  normalizeTicketId,
  parseExplicitTicketTag,
  truncateField,
  truncateMarkdown,
  type SuperAgentCliRequest,
  type SuperAgentConfig,
  type SuperAgentDiscoverableSession,
  type SuperAgentExternalTurn,
  type SuperAgentRoutingEvent,
  type SuperAgentSubscription,
  type SuperAgentTicket,
} from './model.js';
import {
  SUPERAGENT_GUIDE_TEXT,
  buildSuperAgentReceiptCard,
  buildSuperAgentRelayCard,
  buildSuperAgentRelayMirrorCard,
  decideSuperAgentInboundRoute,
  fitMarkdownToCardWire,
  formatConvergedRouterPrompt,
  formatExternalInboundRouterPrompt,
  formatHandbackRouterPrompt,
  formatInternalCompletionFailureNotice,
  formatInternalCompletionRouterPrompt,
  formatPassthroughWorkerPrompt,
  renderSuperAgentRouterContextBlock,
  renderSuperAgentWorkerContextBlock,
  type SuperAgentInboundMessage,
  type SuperAgentResolvedAttachments,
  type SuperAgentRouteDecision,
} from './router.js';
import type { Brand } from '../../im/lark/lark-hosts.js';
import { TURN_REPLY_CARD_MAX_BYTES } from '../../im/lark/turn-reply-card-size.js';
import { SuperAgentStore, superAgentDbPath, type SuperAgentRouterState } from './store.js';
import type { SignedOwnerReadDelegation } from '../owner-read-delegation.js';

export const SUPERAGENT_WORKER_DELIVER_ROUTE = '/api/superagent/worker-deliver';
export const SUPERAGENT_ROUTER_CALLBACK_ROUTE = '/api/superagent/router-callback';
export const SUPERAGENT_EXTERNAL_INBOUND_ROUTE = '/api/superagent/external-inbound';
export const SUPERAGENT_IPC_MAX_BYTES = 256 * 1024;

export interface SuperAgentExternalInboundPayload {
  requestId?: string;
  externalChatId: string;
  externalThreadId: string;
  externalMessageId?: string;
  senderName?: string;
  senderId?: string;
  isOwner?: boolean;
  text: string;
  attachmentsBlock?: string;
}

export interface SuperAgentExternalInboundResult {
  requestId: string;
  path: 'passthrough_external' | 'router_eval';
  ticketId?: string;
  status: 'pending' | 'completed' | 'failed';
  turn: SuperAgentExternalTurn;
}

function formatRoutingSourcePreview(
  senderName: string | undefined,
  text: string | undefined,
  attachmentSummary?: string,
): string {
  const cleanText = (text ?? '').replace(/\s+/g, ' ').trim();
  const attachPart = attachmentSummary ? `[附件：${attachmentSummary}]` : '';
  const body = cleanText
    ? (attachPart && !cleanText.includes(attachmentSummary!) ? `${cleanText} ${attachPart}` : cleanText)
    : (attachPart || '[附件/多媒体消息]');
  const sender = senderName?.trim();
  return truncateField(sender ? `${sender}：${body}` : body, 140);
}

function stableSuperAgentUuid(parts: readonly string[]): string {
  const hex = createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export interface SuperAgentWorkerDeliverPayload {
  routerAppId: string;
  ticketId: string;
  ticketTitle: string;
  originChatId: string;
  workerChatId: string;
  workerThreadRoot?: string;
  workerSessionId?: string;
  turnId: string;
  prompt: string;
  ownerOpenId?: string;
  /** Signed Owner -> Router -> Worker read delegation for this exact turn. */
  ownerReadDelegation?: SignedOwnerReadDelegation;
  workingDir?: string;
}

export interface SuperAgentRouterCallbackPayload {
  kind: 'relay' | 'handback';
  routerAppId: string;
  workerAppId: string;
  workerChatId: string;
  workerThreadRoot?: string;
  workerSessionId?: string;
  request: SuperAgentCliRequest;
}

export interface SuperAgentCliCaller {
  sessionId: string;
  larkAppId: string;
  chatId: string;
  chatType?: 'group' | 'p2p';
  scope?: 'thread' | 'chat';
  rootMessageId?: string;
  ownerOpenId?: string;
  /** 本轮实际触发者（用于 all_chats 外部群防非 Owner 调用管理 CLI）。 */
  callerOpenId?: string;
  /** 已认证 Worker 回合，用于 external 请求的精确结算。 */
  turnId?: string;
  workingDir?: string;
}

export interface SuperAgentServiceDeps {
  larkAppId: string;
  dataDir: string;
  getConfig: () => SuperAgentConfig | undefined;
  /** 判定某个 open_id 是否为当前 Bot 的权威 Owner/Admin（`all_chats` 外部群隔离闸）。 */
  isOwnerOpenId?: (openId: string | undefined) => boolean;
  /**
   * 私聊是否对任意人开放（bot 开了 p2pOpen，或未配任何白名单的 open 模式）。
   * 为 true 时全局 Router 的 DM 面与管理 CLI 必须叠加 Owner 闸，防跨用户串漏。
   */
  isDmOpenToEveryone?: () => boolean;
  /** 外部 host-admin 请求明确 isOwner 时，为合成 Router 回合提供本 Bot 的 Owner 身份。 */
  getRouterOwnerOpenId?: () => string | undefined;
  /** Router 侧：仅当前回合发起人是 Router Owner 且目标 Worker 在 allowlist 时签发只读委派。 */
  mintOwnerReadDelegation?: (input: {
    routerAppId: string;
    routerSessionId?: string;
    routerTurnId: string;
    ticketId: string;
    turnId: string;
    workerAppId: string;
    workerChatId: string;
    workerThreadRoot?: string;
    requesterOpenId?: string;
    requesterIsOwner?: boolean;
    documentEdit?: { documentId: string; operations?: readonly string[] };
  }) => Promise<SignedOwnerReadDelegation | undefined>;
  /** 在指定群/私聊发一条文本消息，返回飞书 messageId（om_...）。 */
  sendText: (chatId: string, text: string, uuid?: string) => Promise<string>;
  /** 在指定群/私聊发一条飞书 JSON 2.0 卡片消息（可选，失败时回退 sendText）。 */
  sendCard?: (chatId: string, cardJson: string, uuid?: string) => Promise<string>;
  /** 查询某条种子消息对应的飞书话题 ID（omt_...），用于拼接直达子话题的 threadAppLink。 */
  resolveThreadId?: (messageId: string) => Promise<string | undefined>;
  /** 当前 Bot 所属飞书/Lark 品牌（决定 applink 域名）。 */
  getBrand?: () => Brand;
  /** unified home 的话题形态与 regularGroupReplyMode，用于拒绝不确定的 thread 归属。 */
  getChatMode?: (chatId: string) => Promise<'group' | 'topic' | 'p2p' | 'unknown'>;
  getRegularGroupMode?: (chatId: string) => 'chat' | 'new-topic' | 'shared' | 'chat-topic' | undefined;
  /** 按语义新建专属飞书跟进群（拉入 Owner 与目标 Worker Bot），返回新建 chatId。 */
  createWorkerGroup?: (input: {
    name: string;
    workerAppId: string;
    ownerOpenId?: string;
    chatMode?: 'group' | 'topic';
    uuid: string;
  }) => Promise<{ chatId: string }>;
  /** 回复指定消息，返回飞书 messageId（om_...）。 */
  replyText: (targetMessageId: string, text: string, replyInThread?: boolean, uuid?: string) => Promise<string>;
  /** 以飞书 JSON 2.0 卡片回复指定消息（可选，失败时回退 replyText）。 */
  replyCard?: (targetMessageId: string, cardJson: string, replyInThread?: boolean, uuid?: string) => Promise<string>;
  /** 在本机当前 daemon 上投递一个 Worker 子 Thread 或被认领的已有会话回合（复用 deliverOwnerBatchTurn）。 */
  deliverLocalWorkerTurn: (input: {
    chatId: string;
    threadRootId?: string;
    turnId: string;
    prompt: string;
    ownerOpenId?: string;
    sessionTitle?: string;
    workingDir?: string;
    /** adopt/已有工单：精确恢复原 session，禁止按锚点另建替代会话。 */
    resumeSessionId?: string;
    ticketId?: string;
    ownerReadDelegation?: SignedOwnerReadDelegation;
  }) => Promise<{ sessionId: string; created: boolean }>;
  /** 列出本机在线 Bot 的可发现会话（供 Router 搜索并中途桥接已有非 Super-Agent 工作会话）。 */
  listPeerSessions?: (opts?: {
    botAppId?: string;
    includeClosed?: boolean;
  }) => Promise<SuperAgentDiscoverableSession[]>;
  /** 在本机当前 daemon 上投递一个 Global Router 回合（用于 Handback 退回重路由）。 */
  deliverLocalRouterTurn: (input: {
    chatId: string;
    turnId: string;
    prompt: string;
    ownerOpenId?: string;
    sessionTitle?: string;
    /** 内部完成事件必须是独立串行回合：Router 忙碌时排队为下一回合，不能被 type-ahead 吸并进宿主回合而丢失 sa-relay turnId。 */
    queueAfterActiveTurn?: true;
  }) => Promise<{ sessionId: string; created: boolean }>;
  /** 跨 daemon 投递给同机另一个 Worker Bot（走 host HMAC loopback IPC）。 */
  deliverPeerWorkerTurn?: (
    targetAppId: string,
    payload: SuperAgentWorkerDeliverPayload,
  ) => Promise<{ ok: boolean; sessionId?: string; error?: string }>;
  /** 现有独立 Owner 故障/诊断私信通道（不用于任务结果，不带原始内容）。 */
  notifyOwner?: (content: string) => Promise<boolean>;
  /** Worker Bot 跨 daemon 回传给 Router Bot（relay / handback）。 */
  forwardRouterCallback?: (
    routerAppId: string,
    payload: SuperAgentRouterCallbackPayload,
  ) => Promise<{ ok: boolean; status: number; body: Record<string, unknown> }>;
  now?: () => number;
  log?: (level: 'info' | 'warn', message: string) => void;
}

export class SuperAgentError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'SuperAgentError';
  }
}

export type SuperAgentInboundHandleResult =
  | { handled: false; decision: SuperAgentRouteDecision }
  | { handled: true; outcome: 'duplicate'; event: SuperAgentRoutingEvent }
  | { handled: true; outcome: 'access_denied'; reason: string }
  | { handled: true; outcome: 'superseded'; reason: 'lease_lost' }
  | { handled: true; outcome: 'router_home_unsupported'; homeChatId: string; reason: string }
  | {
      handled: true;
      outcome: 'passthrough_delivered';
      ticketIds: string[];
      receiptMessageId?: string;
    }
  | {
      handled: true;
      outcome: 'passthrough_failed';
      ticketIds: string[];
      error: string;
    }
  | {
      handled: true;
      outcome: 'router_converged';
      homeChatId: string;
    }
  | {
      handled: true;
      outcome: 'router_converge_failed';
      homeChatId: string;
      error: string;
    };

export interface SuperAgentWorkerTurnSettledInput {
  sessionId: string;
  chatId: string;
  rootMessageId?: string;
  turnId: string;
  outcome: 'delivered' | 'interrupted' | 'no_output';
  startedAt?: number;
  settledAt?: number;
  finalText?: string;
  blocked?: boolean;
}

export interface SuperAgentAutoRelayResult {
  relayed: boolean;
  reason: string;
  ticketId?: string;
}

export interface SuperAgentService {
  /** 尝试在入站热路径做 Fast-Path 直通；未命中时返回 `{ handled: false }` 走正常会话路径。 */
  tryHandleInbound(message: SuperAgentInboundMessage): Promise<SuperAgentInboundHandleResult>;
  /** 为会话构造 `<botmux_superagent_router>` 或 `<botmux_superagent_worker>` 上下文提示块。 */
  renderContextBlock(input: {
    chatId: string;
    chatType?: 'group' | 'p2p';
    scope?: 'thread' | 'chat';
    rootMessageId?: string;
    senderOpenId?: string;
    isOwner?: boolean;
  }): string;
  /** 处理 `botmux superagent ...` 会话内 CLI 请求。 */
  handleCli(req: SuperAgentCliRequest, caller: SuperAgentCliCaller): Promise<Record<string, unknown>>;
  /** 处理同机 Router daemon 发来的 Worker 投递请求。 */
  handleWorkerDeliver(payload: SuperAgentWorkerDeliverPayload): Promise<{ sessionId: string; created: boolean }>;
  /** 处理同机 Worker daemon 发回来的 relay / handback 回调。 */
  handleRouterCallback(payload: SuperAgentRouterCallbackPayload): Promise<Record<string, unknown>>;
  /** 处理通用外部渠道（渠道无关）经本机 Dashboard/IPC 注入的入站消息。 */
  handleExternalInbound(payload: SuperAgentExternalInboundPayload): Promise<SuperAgentExternalInboundResult>;
  /** 宿主层回合结束兜底：若活跃工单子 Worker 结束本轮但未显式调用 relay/handback，则自动把最终答复同步回主入口。 */
  onWorkerTurnSettled(input: SuperAgentWorkerTurnSettledInput): Promise<SuperAgentAutoRelayResult>;
  /** 启动时立即接管上一轮未交接租约；之后只处理到期租约。 */
  recoverStale(opts?: { startup?: boolean }): Promise<void>;
  /** daemon 启动完成后开启一次启动恢复与周期清扫；测试可直接调用 recoverStale。 */
  startRecovery(): void;
  /** 关闭底层 SQLite 连接（测试 / daemon 优雅退出用）。 */
  close(): void;
}

export function superAgentErrorStatus(error: unknown): { status: number; error: string; message: string } {
  if (error instanceof SuperAgentError) {
    return { status: error.status, error: error.code, message: error.message };
  }
  return {
    status: 500,
    error: 'superagent_internal_error',
    message: error instanceof Error ? error.message : String(error),
  };
}

export function createSuperAgentService(deps: SuperAgentServiceDeps): SuperAgentService {
  let store: SuperAgentStore | null = null;
  const now = () => (deps.now ? deps.now() : Date.now());
  const log = (level: 'info' | 'warn', msg: string) => deps.log?.(level, `[superagent:${deps.larkAppId}] ${msg}`);
  const brand = (): Brand => deps.getBrand?.() ?? 'feishu';
  const dmOpenToEveryone = (): boolean => deps.isDmOpenToEveryone?.() ?? false;
  const deliveryLeaseOwner = randomUUID();
  const explicitCallbackTurns = new Set<string>();
  const explicitLegacyCallbackAt = new Map<string, number>();
  const autoRelayedTurns = new Set<string>();
  const autoRelayInFlight = new Set<string>();
  const activeInternalCompletions = new Set<string>();
  const MAX_CALLBACK_TRACK_ENTRIES = 500;
  const activeInboundMessages = new Map<string, number>();
  const activeExternalRequests = new Map<string, number>();
  let recoveryTimer: ReturnType<typeof setInterval> | undefined;
  let recoveryRunning = false;
  let closed = false;

  function trackActive(map: Map<string, number>, key: string, delta: 1 | -1): void {
    const next = (map.get(key) ?? 0) + delta;
    if (next <= 0) map.delete(key);
    else map.set(key, next);
  }

  function serializeInboundRecovery(
    message: SuperAgentInboundMessage,
    resolvedAttachments?: SuperAgentResolvedAttachments,
  ): string {
    // Owner/开放私聊判定在恢复时按当前配置重算，绝不持久化旧授权结论。
    const {
      resolveAttachments: _resolve,
      now: _originalNow,
      senderIsOwner: _senderIsOwner,
      dmOpen: _dmOpen,
      ...persistedMessage
    } = message;
    // Strip transient post-claim callbacks so startup/stale recovery retains the
    // refusal/attachment block without ever re-sending a duplicate chat notice.
    const persistedAttachments = resolvedAttachments
      ? {
          count: resolvedAttachments.count,
          block: resolvedAttachments.block,
          ...(resolvedAttachments.summary ? { summary: resolvedAttachments.summary } : {}),
        }
      : undefined;
    return JSON.stringify({ message: persistedMessage, resolvedAttachments: persistedAttachments });
  }

  function parseInboundRecovery(raw: string): SuperAgentInboundMessage | undefined {
    try {
      const parsed = JSON.parse(raw) as {
        message?: SuperAgentInboundMessage;
        resolvedAttachments?: SuperAgentResolvedAttachments;
      };
      const message = parsed.message;
      if (!message || message.routerAppId !== deps.larkAppId || !message.messageId || !message.chatId) return undefined;
      const resolved = parsed.resolvedAttachments;
      return {
        ...message,
        isSlashCommand: false,
        ...(resolved ? { resolveAttachments: async () => resolved } : {}),
      };
    } catch {
      return undefined;
    }
  }

  function externalResult(turn: SuperAgentExternalTurn): SuperAgentExternalInboundResult {
    return {
      requestId: turn.requestId,
      path: turn.ticketId ? 'passthrough_external' : 'router_eval',
      ...(turn.ticketId ? { ticketId: turn.ticketId } : {}),
      status: turn.status,
      turn,
    };
  }

  function noteExplicitCallback(routerAppId: string, ticketId: string, at: number, workerTurnId?: string): void {
    const cleanTurnId = workerTurnId?.trim();
    if (cleanTurnId) {
      const turnKey = `${routerAppId}:${ticketId}:${cleanTurnId}`;
      if (explicitCallbackTurns.size >= MAX_CALLBACK_TRACK_ENTRIES && !explicitCallbackTurns.has(turnKey)) {
        const oldest = explicitCallbackTurns.values().next().value;
        if (oldest !== undefined) explicitCallbackTurns.delete(oldest);
      }
      explicitCallbackTurns.add(turnKey);
      return;
    }
    const key = `${routerAppId}:${ticketId}`;
    if (explicitLegacyCallbackAt.size >= MAX_CALLBACK_TRACK_ENTRIES && !explicitLegacyCallbackAt.has(key)) {
      const oldest = explicitLegacyCallbackAt.keys().next().value;
      if (oldest !== undefined) explicitLegacyCallbackAt.delete(oldest);
    }
    explicitLegacyCallbackAt.set(key, at);
  }

  function rememberAutoRelayedTurn(turnKey: string): void {
    if (autoRelayedTurns.size >= MAX_CALLBACK_TRACK_ENTRIES && !autoRelayedTurns.has(turnKey)) {
      const oldest = autoRelayedTurns.values().next().value;
      if (oldest !== undefined) autoRelayedTurns.delete(oldest);
    }
    autoRelayedTurns.add(turnKey);
  }

  async function resolveInboundAttachments(
    message: SuperAgentInboundMessage,
  ): Promise<SuperAgentResolvedAttachments | undefined> {
    if (!message.resolveAttachments) return undefined;
    try {
      const resolved = await message.resolveAttachments();
      if (!resolved || !resolved.block.trim()) return undefined;
      return resolved;
    } catch (err) {
      log('warn', `resolveAttachments for ${message.messageId} failed: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  async function sendCardWithTextFallback(chatId: string, cardJson: string, fallbackText: string, uuid?: string): Promise<string> {
    if (deps.sendCard) {
      try {
        return await deps.sendCard(chatId, cardJson, uuid);
      } catch (err) {
        log('warn', `sendCard failed in ${chatId}, falling back to text: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return deps.sendText(chatId, fallbackText, uuid);
  }

  async function replyCardWithTextFallback(
    targetMessageId: string,
    cardJson: string,
    fallbackText: string,
    replyInThread: boolean,
    uuid?: string,
  ): Promise<string> {
    if (deps.replyCard) {
      try {
        return await deps.replyCard(targetMessageId, cardJson, replyInThread, uuid);
      } catch (err) {
        log('warn', `replyCard failed on ${targetMessageId}, falling back to text: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return deps.replyText(targetMessageId, fallbackText, replyInThread, uuid);
  }

  async function tryResolveThreadId(messageId: string): Promise<string | undefined> {
    if (!deps.resolveThreadId) return undefined;
    try {
      const tid = await deps.resolveThreadId(messageId);
      return typeof tid === 'string' && tid.startsWith('omt_') ? tid : undefined;
    } catch {
      return undefined;
    }
  }

  /** 将来自主入口的直通/追投消息镜像留痕到对应飞书子话题（无 @ 不会重入触发 Worker）。 */
  async function mirrorToWorkerSubThread(
    ticket: SuperAgentTicket,
    input: {
      label: string;
      body: string;
      senderName?: string;
      skipIfSameChatAndRoot?: { chatId: string; rootId?: string };
    },
  ): Promise<void> {
    if (!ticket.workerThreadRoot) return;
    if (
      input.skipIfSameChatAndRoot
      && ticket.workerChatId === input.skipIfSameChatAndRoot.chatId
      && ticket.workerThreadRoot === input.skipIfSameChatAndRoot.rootId
    ) {
      return;
    }
    const preview = truncateField(input.body, 800);
    if (!preview) return;
    const who = input.senderName ? `（${input.senderName}）` : '';
    await deps
      .replyText(ticket.workerThreadRoot, `↪ [${input.label} · ${ticket.ticketId}]${who}\n${preview}`, true)
      .catch(err => log('warn', `mirror to sub-thread ${ticket.ticketId} failed: ${err instanceof Error ? err.message : String(err)}`));
  }

  function getStore(): SuperAgentStore {
    if (closed) {
      throw new SuperAgentError(503, 'superagent_service_closed', 'Super-Agent 服务已关闭');
    }
    if (!store) {
      store = new SuperAgentStore(superAgentDbPath(deps.dataDir));
    }
    return store;
  }

  function leaseOwned(routerAppId: string, event: SuperAgentRoutingEvent): boolean {
    return event.leaseOwner === deliveryLeaseOwner
      && event.leaseAttempt !== undefined
      && getStore().routingEventLeaseMatches(routerAppId, event.sourceMessageId, deliveryLeaseOwner, event.leaseAttempt);
  }

  function superseded(): SuperAgentInboundHandleResult {
    return { handled: true, outcome: 'superseded', reason: 'lease_lost' };
  }

  /** 统一计算「全局唯一 Router 会话」的锚定主会话 ID（单一事实源）。 */
  function resolveUnifiedHomeChatId(
    cfg: SuperAgentConfig,
    state: SuperAgentRouterState | undefined,
    fallbackChatId: string,
    fallbackChatType?: 'group' | 'p2p',
  ): string {
    const excluded = new Set(cfg.excludedChatIds ?? []);
    const configuredHome = cfg.routerHomeChatId && !excluded.has(cfg.routerHomeChatId) ? cfg.routerHomeChatId : undefined;
    const persistedHome = state?.homeChatId && !excluded.has(state.homeChatId) ? state.homeChatId : undefined;
    const firstGlobalHome = cfg.globalChatIds?.find(chatId => !excluded.has(chatId));
    return configuredHome
      ?? persistedHome
      ?? (fallbackChatType === 'p2p' && !excluded.has(fallbackChatId) ? fallbackChatId : undefined)
      ?? firstGlobalHome
      ?? fallbackChatId;
  }

  /** 话题群/new-topic 的真人消息归属与合成 chat-scope Router 不确定，显式拒绝而不是静默错配。 */
  async function isUnsupportedUnifiedHome(
    cfg: SuperAgentConfig,
    chatId: string,
    chatType?: 'group' | 'p2p',
  ): Promise<boolean> {
    if (!isUnifiedRouterMode(cfg) || chatType === 'p2p') return false;
    if (deps.getRegularGroupMode?.(chatId) === 'new-topic') return true;
    if (!deps.getChatMode) return false;
    try {
      return (await deps.getChatMode(chatId)) === 'topic';
    } catch (error) {
      log('warn', `unified home chat mode probe failed for ${chatId}, rejecting home: ${error instanceof Error ? error.message : String(error)}`);
      return true;
    }
  }

  /** 只在已有数据库或开启配置时才触碰 SQLite，保证未启用 Super-Agent 的 bot 零落盘。 */
  function getEnabledConfigOrThrow(): SuperAgentConfig {
    const cfg = deps.getConfig();
    if (cfg?.enabled !== true) {
      throw new SuperAgentError(403, 'superagent_disabled', '当前 Bot 未启用 Super-Agent 模式（请先通过 /botconfig set superAgent \'{"enabled":true}\' 开启）。');
    }
    return cfg;
  }

  async function deliverToTargetWorker(input: {
    ticket: SuperAgentTicket;
    workerAppId: string;
    workerChatId: string;
    workerThreadRoot?: string;
    workerSessionId?: string;
    turnId: string;
    prompt: string;
    ownerOpenId?: string;
    workingDir?: string;
    /** Router turn facts used only to mint the signed Owner read delegation. */
    routerSessionId?: string;
    routerTurnId?: string;
    requesterOpenId?: string;
    requesterIsOwner?: boolean;
    ownerEditDocumentId?: string;
  }): Promise<{ sessionId?: string; created?: boolean }> {
    let ownerReadDelegation: SignedOwnerReadDelegation | undefined;
    if (input.requesterOpenId && input.requesterIsOwner !== false && deps.mintOwnerReadDelegation) {
      try {
        ownerReadDelegation = await deps.mintOwnerReadDelegation({
          routerAppId: deps.larkAppId,
          ...(input.routerSessionId ? { routerSessionId: input.routerSessionId } : {}),
          routerTurnId: input.routerTurnId ?? input.ticket.originMessageId ?? input.turnId,
          ticketId: input.ticket.ticketId,
          turnId: input.turnId,
          workerAppId: input.workerAppId,
          workerChatId: input.workerChatId,
          ...(input.workerThreadRoot ? { workerThreadRoot: input.workerThreadRoot } : {}),
          requesterOpenId: input.requesterOpenId,
          requesterIsOwner: input.requesterIsOwner,
          ...(input.ownerEditDocumentId ? { documentEdit: { documentId: input.ownerEditDocumentId } } : {}),
        });
      } catch { ownerReadDelegation = undefined; }
    }

    if (input.workerAppId === deps.larkAppId) {
      const res = await deps.deliverLocalWorkerTurn({
        chatId: input.workerChatId,
        ...(input.workerThreadRoot ? { threadRootId: input.workerThreadRoot } : {}),
        turnId: input.turnId,
        prompt: input.prompt,
        // Keep this legacy owner-fallback input unchanged. Owner-read authorization
        // instead requires the signed, actual-requester delegation below.
        ownerOpenId: input.ownerOpenId,
        sessionTitle: `${input.ticket.ticketId} · ${input.ticket.title}`,
        workingDir: input.workingDir ?? input.ticket.workingDir,
        ...(input.workerSessionId ? { resumeSessionId: input.workerSessionId } : {}),
        ticketId: input.ticket.ticketId,
        ...(ownerReadDelegation ? { ownerReadDelegation } : {}),
      });
      return { sessionId: res.sessionId, created: res.created };
    }

    if (!deps.deliverPeerWorkerTurn) {
      throw new SuperAgentError(503, 'peer_worker_delivery_unavailable', `未配置跨 Bot 投递通道，无法路由到 ${input.workerAppId}`);
    }
    const peerRes = await deps.deliverPeerWorkerTurn(input.workerAppId, {
      routerAppId: deps.larkAppId,
      ticketId: input.ticket.ticketId,
      ticketTitle: input.ticket.title,
      originChatId: input.ticket.originChatId,
      workerChatId: input.workerChatId,
      ...(input.workerThreadRoot ? { workerThreadRoot: input.workerThreadRoot } : {}),
      ...(input.workerSessionId ? { workerSessionId: input.workerSessionId } : {}),
      turnId: input.turnId,
      prompt: input.prompt,
      ...(ownerReadDelegation ? { ownerReadDelegation } : {}),
      // 注意：绝不跨应用传递 app-scoped open_id（遵循 CLAUDE.md 身份边界铁律）
      ...(input.workingDir ?? input.ticket.workingDir ? { workingDir: input.workingDir ?? input.ticket.workingDir } : {}),
    });
    if (!peerRes.ok) {
      throw new SuperAgentError(502, 'peer_worker_delivery_failed', peerRes.error || `投递到子 Bot ${input.workerAppId} 失败`);
    }
    return { sessionId: peerRes.sessionId };
  }

  async function tryHandleInboundImpl(
    message: SuperAgentInboundMessage,
    handoff: { ticketIds: Set<string>; routerHomeChatId?: string },
  ): Promise<SuperAgentInboundHandleResult> {
    const cfg = deps.getConfig();
    if (cfg?.enabled !== true) {
      return { handled: false, decision: { kind: 'disabled' } };
    }
    startRecovery();
    const db = getStore();
    const ts = message.now ?? now();
    const senderIsOwner = message.senderIsOwner ?? (deps.isOwnerOpenId ? deps.isOwnerOpenId(message.senderOpenId) : false);
    const dmOpen = message.dmOpen ?? dmOpenToEveryone();
    const finalOnlyOrigin = isFinalOnlyOrigin(cfg, message.chatId);
    const decision = decideSuperAgentInboundRoute({
      config: cfg,
      message: { ...message, senderIsOwner, dmOpen, now: ts },
      lookup: {
        getRoutingEvent: (appId, msgId) => db.getRoutingEvent(appId, msgId),
        getTicket: (appId, ticketId) => db.getTicket(appId, ticketId),
        findTicketsBySubscription: (appId, kind, chatId, refId) =>
          db.findTicketsBySubscription(appId, kind, chatId, refId, { includeDone: true }),
        listActiveTickets: (appId, limit) => db.listTickets(appId, { activeOnly: true, limit }),
      },
    });

    if (decision.kind === 'duplicate') {
      return { handled: true, outcome: 'duplicate', event: decision.event };
    }
    if (decision.kind === 'not_surface' && isUnifiedRouterMode(cfg)) {
      const state = db.getRouterState(deps.larkAppId);
      const reservedHome = cfg.routerHomeChatId ?? state?.homeChatId ?? cfg.globalChatIds?.[0];
      if (reservedHome && message.chatId === reservedHome) {
        // unified home 的 chat-scope 会话保存全部私有路由历史；未过入口面闸的发言
        // 不能回落普通管线复用同一锚点。其它普通群仍按原路径工作。
        const reason = '当前发言者无权进入 unified Router 主会话';
        await deps.replyText(message.messageId, `⚠️ ${reason}。`, false).catch(() => undefined);
        return { handled: true, outcome: 'access_denied', reason };
      }
    }
    if (decision.kind === 'router_eval' && isUnifiedRouterMode(cfg)) {
      const existingState = db.getRouterState(deps.larkAppId);
      const resolvedHomeChatId = resolveUnifiedHomeChatId(cfg, existingState, message.chatId, message.chatType);
      if (await isUnsupportedUnifiedHome(cfg, resolvedHomeChatId, message.chatType)) {
        const reason = 'unified Router 主会话不支持话题群或 new-topic 群，请改用 Owner 私聊或普通群，避免真人与合成会话落点不一致';
        await deps.replyText(message.messageId, `⚠️ ${reason}。`, false).catch(() => undefined);
        return { handled: true, outcome: 'router_home_unsupported', homeChatId: resolvedHomeChatId, reason };
      }
      if (closed) {
        return { handled: false, decision: { kind: 'disabled' } };
      }
      db.upsertRouterState(
        deps.larkAppId,
        {
          homeChatId: resolvedHomeChatId,
          lastOriginChatId: message.chatId,
          lastOriginMessageId: message.messageId,
        },
        ts,
      );
      // 已经在主 Router 会话里说话 → 走原生会话管线（保留附件/引用/流式卡全能力）
      if (message.chatId === resolvedHomeChatId) {
        return { handled: false, decision };
      }
      // 来自其他群/私聊的 Slow Path 消息 → 汇聚进唯一 1 个全局 Router 会话
      const resolvedAttachments = await resolveInboundAttachments(message);
      if (closed) {
        return { handled: false, decision: { kind: 'disabled' } };
      }
      const convergeClaim = db.claimRoutingEvent({
        routerAppId: deps.larkAppId,
        sourceChatId: message.chatId,
        sourceMessageId: message.messageId,
        sourcePreview: formatRoutingSourcePreview(message.senderName, message.text, resolvedAttachments?.summary),
        parentMessageId: message.parentId,
        rootMessageId: message.rootId,
        path: 'router_converge',
        targetAppId: deps.larkAppId,
        targetChatId: resolvedHomeChatId,
        detail: `converge:${message.chatId}->${resolvedHomeChatId}`,
        leaseOwner: deliveryLeaseOwner,
        recoveryPayload: serializeInboundRecovery(message, resolvedAttachments),
        now: ts,
      });
      if (!convergeClaim.claimed) {
        return { handled: true, outcome: 'duplicate', event: convergeClaim.existing };
      }
      if (!convergeClaim.reclaimed && resolvedAttachments?.onClaimed) {
        try {
          await resolvedAttachments.onClaimed();
        } catch (err) {
          log('warn', `post-claim attachment hook for ${message.messageId} failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (closed) {
          return { handled: false, decision: { kind: 'disabled' } };
        }
      }
      const convergedPrompt = formatConvergedRouterPrompt({
        sourceChatId: message.chatId,
        sourceChatType: message.chatType,
        sourceMessageId: message.messageId,
        senderName: message.senderName,
        senderOpenId: message.senderOpenId,
        text: message.text,
        homeChatId: resolvedHomeChatId,
        attachmentsBlock: resolvedAttachments?.block,
      });
      try {
        await deps.deliverLocalRouterTurn({
          chatId: resolvedHomeChatId,
          turnId: `sa-converge:${message.messageId}`,
          prompt: convergedPrompt,
          ownerOpenId: message.senderOpenId,
          sessionTitle: 'Super-Agent 全局唯一路由',
        });
        handoff.routerHomeChatId = resolvedHomeChatId;
        if (closed) {
          return { handled: true, outcome: 'router_converge_failed', homeChatId: resolvedHomeChatId, error: 'superagent_service_closed' };
        }
        if (!leaseOwned(deps.larkAppId, convergeClaim.event)) return superseded();
        const settled = db.settleRoutingEvent(deps.larkAppId, message.messageId, 'delivered', {
          detail: `converged_to:${resolvedHomeChatId}`,
          expectedLeaseOwner: deliveryLeaseOwner,
          expectedLeaseAttempt: convergeClaim.event.leaseAttempt,
          now: now(),
        });
        if (!settled) return superseded();
        return { handled: true, outcome: 'router_converged', homeChatId: resolvedHomeChatId };
      } catch (err) {
        if (closed) {
          return handoff.routerHomeChatId
            ? { handled: true, outcome: 'router_converge_failed', homeChatId: resolvedHomeChatId, error: 'superagent_service_closed' }
            : { handled: false, decision: { kind: 'disabled' } };
        }
        const errorText = err instanceof Error ? err.message : String(err);
        if (!leaseOwned(deps.larkAppId, convergeClaim.event)) return superseded();
        const failed = db.settleRoutingEvent(deps.larkAppId, message.messageId, 'failed', {
          detail: errorText,
          expectedLeaseOwner: deliveryLeaseOwner,
          expectedLeaseAttempt: convergeClaim.event.leaseAttempt,
          now: now(),
        });
        if (!failed) return superseded();
        log('warn', `converge ${message.chatId}/${message.messageId} -> ${resolvedHomeChatId} failed: ${errorText}`);
        if (finalOnlyOrigin) {
          await notifyFinalOnlyFailureOnce(
            `${message.messageId}:converge`,
            '⚠️ 有一条消息暂时未能进入全局汇总，已保留内部记录；请稍后重试或重新发送。',
          );
        } else {
          await deps
            .replyText(
              message.messageId,
              `⚠️ 汇聚到全局 Router 会话失败（${errorText}），请稍后重试。`,
              false,
            )
            .catch(() => undefined);
        }
        return { handled: true, outcome: 'router_converge_failed', homeChatId: resolvedHomeChatId, error: errorText };
      }
    }
    if (decision.kind !== 'passthrough') {
      return { handled: false, decision };
    }

    const primaryTicket = decision.tickets[0];
    const resolvedAttachments = await resolveInboundAttachments(message);
    if (closed) {
      return { handled: false, decision: { kind: 'disabled' } };
    }
    const claim = db.claimRoutingEvent({
      routerAppId: deps.larkAppId,
      sourceChatId: message.chatId,
      sourceMessageId: message.messageId,
      sourcePreview: formatRoutingSourcePreview(message.senderName, decision.strippedText || message.text, resolvedAttachments?.summary),
      parentMessageId: message.parentId,
      rootMessageId: message.rootId,
      path: decision.path,
      ticketId: primaryTicket.ticketId,
      targetAppId: primaryTicket.workerAppId ?? deps.larkAppId,
      targetChatId: primaryTicket.workerChatId,
      targetThreadRoot: primaryTicket.workerThreadRoot,
      detail: decision.reason,
      leaseOwner: deliveryLeaseOwner,
      recoveryPayload: serializeInboundRecovery(message, resolvedAttachments),
      turnClaims: decision.tickets.map(ticket => ({
        ticketId: ticket.ticketId,
        turnId: `sa-pt:${message.messageId}:${ticket.ticketId}`,
      })),
      now: ts,
    });
    if (!claim.claimed) {
      return { handled: true, outcome: 'duplicate', event: claim.existing };
    }
    if (!claim.reclaimed && resolvedAttachments?.onClaimed) {
      try {
        await resolvedAttachments.onClaimed();
      } catch (err) {
        log('warn', `post-claim attachment hook for ${message.messageId} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (closed) {
        return { handled: false, decision: { kind: 'disabled' } };
      }
    }

    const previouslyDelivered = new Set(claim.event.deliveredTicketIds ?? []);
    const allDeliveredIds = new Set(previouslyDelivered);
    const deliveredTickets: SuperAgentTicket[] = [];
    // 仅记录条件写回成功（未在投递期间被人工 closed）的工单；回执卡锚点订阅只挂这些票。
    const routedTickets: SuperAgentTicket[] = [];
    const errors: string[] = [];

    for (const candidate of decision.tickets) {
      if (closed) break;
      if (previouslyDelivered.has(candidate.ticketId)) continue;
      // 投递前按最新持久态复核（防人工中途关单/退订；允许 done 态自动重开续接，仅拦截 closed）
      const fresh = db.getTicket(deps.larkAppId, candidate.ticketId);
      if (!fresh || !isTicketReusableStatus(fresh.status) || !isTicketBoundToWorker(fresh)) {
        errors.push(`${candidate.ticketId}: 工单已关闭或未绑定 Worker Thread`);
        continue;
      }
      const workerAppId = fresh.workerAppId ?? deps.larkAppId;
      const workerChatId = fresh.workerChatId!;
      const workerThreadRoot = fresh.workerThreadRoot;
      const turnClaim = claim.event.workerTurns?.[fresh.ticketId];
      if (!turnClaim) {
        errors.push(`${fresh.ticketId}: 缺少持久 Worker 回合代际`);
        continue;
      }
      const prompt = formatPassthroughWorkerPrompt({
        ticket: fresh,
        reason: decision.reason,
        senderName: message.senderName,
        senderOpenId: message.senderOpenId,
        sourceChatId: message.chatId,
        sourceMessageId: message.messageId,
        text: decision.strippedText,
        attachmentsBlock: resolvedAttachments?.block,
      });

      try {
        const res = await deliverToTargetWorker({
          ticket: fresh,
          workerAppId,
          workerChatId,
          workerThreadRoot,
          workerSessionId: fresh.workerSessionId,
          turnId: turnClaim.turnId,
          prompt,
          ownerOpenId: workerAppId === deps.larkAppId ? (message.senderOpenId ?? fresh.ownerOpenId) : undefined,
          routerTurnId: message.messageId,
          requesterOpenId: message.senderOpenId,
          requesterIsOwner: senderIsOwner,
        });
        handoff.ticketIds.add(fresh.ticketId);
        if (closed) {
          return {
            handled: true,
            outcome: 'passthrough_failed',
            ticketIds: [...handoff.ticketIds],
            error: 'superagent_service_closed',
          };
        }
        if (!leaseOwned(deps.larkAppId, claim.event)) return superseded();
        allDeliveredIds.add(fresh.ticketId);
        // 条件写回：允许 done 态自动重开为 running，但若投递 await 期间工单被人工关闭（closed），绝不复活。
        const routed = db.markRoutedIfActive(deps.larkAppId, fresh.ticketId, {
          ...(res.sessionId ? { workerSessionId: res.sessionId } : {}),
          sourceMessageId: message.messageId,
          workerTurnId: turnClaim.turnId,
          workerGeneration: turnClaim.generation,
          allowDoneReopen: true,
          now: now(),
        });
        // 将用户自己的这条全局消息也登记为 anchor_msg，方便后续直接引用链式直通；
        // 工单已在投递期间终态时不再登记（订阅查询也只返回活跃工单，双保险）。
        if (routed && isGlobalRouterSurface(cfg, message.chatId, message.chatType, { isOwner: senderIsOwner, dmOpen })) {
          db.subscribe(deps.larkAppId, fresh.ticketId, 'anchor_msg', message.chatId, message.messageId, now());
        }
        if (routed) routedTickets.push(routed);
        deliveredTickets.push(routed ?? fresh);
      } catch (err) {
        if (closed) break;
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`${fresh.ticketId}: ${msg}`);
        log('warn', `passthrough to ${fresh.ticketId} failed: ${msg}`);
      }
    }

    if (closed) {
      if (handoff.ticketIds.size > 0) {
        return {
          handled: true,
          outcome: 'passthrough_failed',
          ticketIds: [...handoff.ticketIds],
          error: 'superagent_service_closed',
        };
      }
      return { handled: false, decision: { kind: 'disabled' } };
    }

    if (deliveredTickets.length === 0 && (allDeliveredIds.size === 0 || errors.length > 0)) {
      const errorText = errors.join('; ') || 'passthrough_delivery_failed';
      const settled = db.settleRoutingEvent(deps.larkAppId, message.messageId, 'failed', {
        detail: errorText,
        deliveredTicketIds: [...allDeliveredIds],
        expectedLeaseOwner: deliveryLeaseOwner,
        expectedLeaseAttempt: claim.event.leaseAttempt,
        now: now(),
      });
      if (!settled) return superseded();
      if (finalOnlyOrigin) {
        await notifyFinalOnlyFailureOnce(
          `${message.messageId}:passthrough_failed`,
          '⚠️ 有一条消息未能直通到子任务，已保留内部记录；请稍后重试或重新发送。',
        );
      } else {
        await deps
          .replyText(
            message.messageId,
            `⚠️ 直通路由到 ${primaryTicket.ticketId} 失败（${errorText}），请稍后重试或直接发新消息由全局 Router 处理。`,
            false,
          )
          .catch(() => undefined);
      }
      return {
        handled: true,
        outcome: 'passthrough_failed',
        ticketIds: decision.tickets.map(t => t.ticketId),
        error: errorText,
      };
    }

    const detail = errors.length > 0 ? `partial_ok: ${errors.join('; ')}` : decision.reason;
    const settled = db.settleRoutingEvent(deps.larkAppId, message.messageId, errors.length > 0 ? 'failed' : 'delivered', {
      detail,
      deliveredTicketIds: [...allDeliveredIds],
      expectedLeaseOwner: deliveryLeaseOwner,
      expectedLeaseAttempt: claim.event.leaseAttempt,
      now: now(),
    });
    if (!settled) return superseded();
    if (finalOnlyOrigin && errors.length > 0) {
      await notifyFinalOnlyFailureOnce(
        `${message.messageId}:partial`,
        '⚠️ 有一条消息只直通到部分子任务，另有子任务未能送达，已保留内部记录。',
      );
    }

    let receiptMessageId: string | undefined;
    // 如果用户在私聊里直接点开子线程回复串发消息（rootId 正是该子线程的 workerThreadRoot），
    // 不额外在子线程里刷「已直通」回执，让子线程内体验和原生直聊一致。
    const typedDirectlyInsideSubThread = Boolean(
      message.rootId
      && deliveredTickets.length === 1
      && deliveredTickets[0].workerChatId === message.chatId
      && deliveredTickets[0].workerThreadRoot === message.rootId,
    );
    if (!typedDirectlyInsideSubThread) {
      const mirrorBody = resolvedAttachments && resolvedAttachments.count > 0
        ? [
            decision.strippedText.trim(),
            `（附 ${resolvedAttachments.count} 个附件${resolvedAttachments.summary ? `：${resolvedAttachments.summary}` : ''}）`,
          ].filter(Boolean).join(' ')
        : decision.strippedText;
      for (const t of deliveredTickets) {
        await mirrorToWorkerSubThread(t, {
          label: '主入口直通',
          body: mirrorBody,
          senderName: message.senderName,
          skipIfSameChatAndRoot: { chatId: message.chatId, rootId: message.rootId },
        });
      }
    }

    const suppressPassthroughReceipt = finalOnlyOrigin;
    if (deliveredTickets.length > 0 && isGlobalRouterSurface(cfg, message.chatId, message.chatType, { isOwner: senderIsOwner, dmOpen }) && !typedDirectlyInsideSubThread && !suppressPassthroughReceipt) {
      const ticketLabel = deliveredTickets.map(t => `${t.ticketId}（${t.title}）`).join('、');
      const partialNote = errors.length > 0 ? `\n⚠️ 部分投递失败：${errors.join('；')}` : '';
      receiptMessageId = await deps
        .replyText(
          message.messageId,
          `↪ 已直通至子线程 ${ticketLabel}（未消耗全局 Router 推理）。${partialNote}`,
          false,
        )
        .catch(() => undefined);
      if (receiptMessageId && !closed) {
        // 只给条件写回成功的工单挂回执锚点：投递期间被人工 closed 的票不再产生可路由订阅。
        for (const t of routedTickets) {
          db.subscribe(deps.larkAppId, t.ticketId, 'anchor_msg', message.chatId, receiptMessageId, now());
        }
      }
    }

    return {
      handled: true,
      outcome: 'passthrough_delivered',
      ticketIds: decision.tickets.map(t => t.ticketId).filter(id => allDeliveredIds.has(id)),
      ...(receiptMessageId ? { receiptMessageId } : {}),
    };
  }

  async function tryHandleInbound(message: SuperAgentInboundMessage): Promise<SuperAgentInboundHandleResult> {
    if (closed) {
      return { handled: false, decision: { kind: 'disabled' } };
    }
    const key = `${message.routerAppId}:${message.messageId}`;
    const handoff: { ticketIds: Set<string>; routerHomeChatId?: string } = { ticketIds: new Set() };
    trackActive(activeInboundMessages, key, 1);
    try {
      return await tryHandleInboundImpl(message, handoff);
    } catch (error) {
      if (!handoff.routerHomeChatId && handoff.ticketIds.size === 0) throw error;
      // 任何下游已接受输入后都不得让 daemon 回落普通管线形成第二个真人回合。
      // 落 failed 供同 turnId 重试；Worker 入口幂等负责抑制交接成功但结算丢失的窗口。
      const errorText = error instanceof Error ? error.message : String(error);
      if (closed) {
        if (handoff.routerHomeChatId) {
          return { handled: true, outcome: 'router_converge_failed', homeChatId: handoff.routerHomeChatId, error: errorText };
        }
        return {
          handled: true,
          outcome: 'passthrough_failed',
          ticketIds: [...handoff.ticketIds],
          error: errorText,
        };
      }
      const currentEvent = getStore().getRoutingEvent(deps.larkAppId, message.messageId);
      if (currentEvent && !leaseOwned(deps.larkAppId, currentEvent)) return superseded();
      let failedSettle: SuperAgentRoutingEvent | undefined;
      try {
        failedSettle = getStore().settleRoutingEvent(deps.larkAppId, message.messageId, 'failed', {
          detail: `post_handoff_bookkeeping_failed: ${errorText}`,
          deliveredTicketIds: [...handoff.ticketIds],
          expectedLeaseOwner: deliveryLeaseOwner,
          expectedLeaseAttempt: currentEvent?.leaseAttempt,
          now: now(),
        });
      } catch { /* 原始异常优先，恢复清扫/消息重投仍可接管 */ }
      if (!failedSettle) return superseded();
      if (isFinalOnlyOrigin(deps.getConfig(), message.chatId)) {
        await notifyFinalOnlyFailureOnce(
          `${message.messageId}:post_handoff`,
          '⚠️ 有一条消息已交接，但后续记录未完成，已保留内部记录。',
        );
      } else {
        await deps.replyText(message.messageId, `⚠️ 消息已交接，但后续记账失败（${errorText}）；重试将按原回合幂等处理。`, false).catch(() => undefined);
      }
      if (handoff.routerHomeChatId) {
        return { handled: true, outcome: 'router_converge_failed', homeChatId: handoff.routerHomeChatId, error: errorText };
      }
      return {
        handled: true,
        outcome: 'passthrough_failed',
        ticketIds: [...handoff.ticketIds],
        error: errorText,
      };
    } finally {
      trackActive(activeInboundMessages, key, -1);
    }
  }

  function renderContextBlock(input: {
    chatId: string;
    chatType?: 'group' | 'p2p';
    scope?: 'thread' | 'chat';
    rootMessageId?: string;
    senderOpenId?: string;
    isOwner?: boolean;
  }): string {
    if (closed) return '';
    const cfg = deps.getConfig();
    // 1. 先检查当前会话是否是某个已绑定的 Worker 子 Thread（即便本 bot 未开启 Router 模式，也可能是跨 Bot 的 Worker）
    if (input.scope === 'thread' && input.rootMessageId) {
      try {
        const db = cfg?.enabled === true ? getStore() : store;
        const workerTicket = db?.findTicketByWorkerThread(deps.larkAppId, input.chatId, input.rootMessageId, {
          includeClosed: true,
        });
        if (workerTicket && isTicketReusableStatus(workerTicket.status)) {
          return renderSuperAgentWorkerContextBlock(workerTicket);
        }
      } catch {
        /* 读失败不影响普通会话启动 */
      }
    }

    // 2. 再检查是否是本 Bot 的 Global Router 入口面（all_chats 外部群 / 开放私聊严格校验 isOwner 防私有工单泄露）
    const isOwner = input.isOwner ?? (deps.isOwnerOpenId ? deps.isOwnerOpenId(input.senderOpenId) : false);
    if (!isGlobalRouterSurface(cfg, input.chatId, input.chatType, { isOwner, dmOpen: dmOpenToEveryone() })) return '';
    // 若当前在全局群里的独立子 Thread（即已派出的子话题），不应同时当成全局 Router
    if (input.scope === 'thread' && input.rootMessageId) {
      try {
        const ticket = getStore().findTicketByWorkerThread(deps.larkAppId, input.chatId, input.rootMessageId, {
          includeClosed: true,
        });
        if (ticket) return renderSuperAgentWorkerContextBlock(ticket);
      } catch { /* ignore */ }
    }

    try {
      const limit = cfg!.maxInlineTickets ?? SUPERAGENT_LIMITS.defaultInlineTickets;
      const db = getStore();
      const activeTickets = db.listTickets(deps.larkAppId, { activeOnly: true, limit });
      const recentDoneTickets = db.listRecentDoneTickets(deps.larkAppId, 5);
      const homeChatId = resolveUnifiedHomeChatId(cfg!, db.getRouterState(deps.larkAppId), input.chatId, input.chatType);
      return renderSuperAgentRouterContextBlock({
        activeTickets,
        recentDoneTickets,
        config: cfg!,
        currentChatId: input.chatId,
        homeChatId,
      });
    } catch (err) {
      log('warn', `renderContextBlock failed: ${err instanceof Error ? err.message : String(err)}`);
      return '';
    }
  }

  function assertExternalRequestBinding(req: SuperAgentCliRequest): void {
    const requestId = req.externalRequestId?.trim();
    if (!requestId) return;
    const turn = getStore().getExternalTurn(deps.larkAppId, requestId);
    if (!turn) throw new SuperAgentError(404, 'external_turn_not_found', `未找到外部请求 ${requestId}`);
    if (turn.status !== 'pending') {
      throw new SuperAgentError(409, 'external_turn_not_pending', `外部请求 ${requestId} 已处于 ${turn.status}，不能重新绑定`);
    }
    if ((req.externalChatId?.trim() && req.externalChatId.trim() !== turn.externalChatId)
      || (req.externalRefId?.trim() && req.externalRefId.trim() !== turn.externalThreadId)) {
      throw new SuperAgentError(409, 'external_turn_target_mismatch', `外部请求 ${requestId} 的 chat/thread 与绑定参数不一致`);
    }
  }

  function bindExternalRequestOrThrow(req: SuperAgentCliRequest, ticketId: string, nowMs: number, workerTurnId: string): SuperAgentExternalTurn | undefined {
    const requestId = req.externalRequestId?.trim();
    if (!requestId) return undefined;
    const bound = getStore().bindExternalTurnTicket(deps.larkAppId, requestId, ticketId, nowMs, workerTurnId);
    if (!bound) {
      throw new SuperAgentError(409, 'external_turn_not_pending', `外部请求 ${requestId} 在绑定期间已结算或不存在`);
    }
    return bound;
  }

  async function executeRouteAction(req: SuperAgentCliRequest, caller: SuperAgentCliCaller): Promise<Record<string, unknown>> {
    const cfg = getEnabledConfigOrThrow();
    const db = getStore();
    const ts = now();
    assertExternalRequestBinding(req);
    if (req.ownerEditDocumentId) {
      if (!/^[A-Za-z0-9_-]{1,200}$/.test(req.ownerEditDocumentId)) {
        throw new SuperAgentError(400, 'invalid_owner_edit_document', 'ownerEditDocumentId 非法');
      }
      if (!deps.isOwnerOpenId || !deps.isOwnerOpenId(caller.callerOpenId)) {
        throw new SuperAgentError(403, 'superagent_owner_required', '文档编辑委派仅限 Bot Owner 本人在当前回合显式发起。');
      }
    }

    const routerState = db.getRouterState(deps.larkAppId);
    const homeChatId = cfg.routerHomeChatId ?? routerState?.homeChatId;
    const effectiveOriginChatId = req.originChatId
      ? (isValidChatId(req.originChatId) ? req.originChatId.trim() : (() => { throw new SuperAgentError(400, 'invalid_origin_chat', 'originChatId 非法'); })())
      : (isUnifiedRouterMode(cfg) && homeChatId && caller.chatId === homeChatId && routerState?.lastOriginChatId
          ? routerState.lastOriginChatId
          : caller.chatId);
    const finalOnlyOrigin = isFinalOnlyOrigin(cfg, effectiveOriginChatId);
    const routeSourceMessageId = req.externalRequestId?.trim()
      ? `external:${req.externalRequestId.trim()}`
      : routerState?.lastOriginChatId === effectiveOriginChatId
        ? routerState.lastOriginMessageId
        : caller.rootMessageId;
    const externalRequestId = req.externalRequestId?.trim();
    const priorExternalTurn = externalRequestId ? db.getExternalTurn(deps.larkAppId, externalRequestId) : undefined;
    const externalWorkerTurnId = externalRequestId
      ? (priorExternalTurn?.workerTurnId && priorExternalTurn.workerTurnId !== `sa-ext-router:${externalRequestId}`
          ? priorExternalTurn.workerTurnId
          : `sa-ext:${externalRequestId}`)
      : undefined;

    if (req.adoptSessionId?.trim()) {
      const adoptId = req.adoptSessionId.trim();
      if (req.isNew || req.createGroup || req.ticketId) {
        throw new SuperAgentError(400, 'conflicting_route_options', '--adopt-session 不能与 --new / --new-group / --ticket 同时指定');
      }
      if (!deps.isOwnerOpenId || !deps.isOwnerOpenId(caller.callerOpenId)) {
        throw new SuperAgentError(403, 'superagent_owner_required', '跨会话中途认领桥接仅限 Bot Owner 本人。');
      }
      const brief = (req.brief ?? req.message ?? '').trim();
      if (!brief) throw new SuperAgentError(400, 'missing_brief', 'route --adopt-session 必须提供 --brief 或 --message');
      if (adoptId === caller.sessionId) {
        throw new SuperAgentError(400, 'cannot_adopt_router_session', '不能把全局 Router 自身会话认领为子 Worker 工单');
      }
      if (!deps.listPeerSessions) {
        throw new SuperAgentError(503, 'session_discovery_unavailable', '当前运行环境未启用跨 Bot 会话发现能力');
      }
      if (req.workerAppId && !isValidAppId(req.workerAppId)) {
        throw new SuperAgentError(400, 'invalid_worker_app', 'workerAppId 非法');
      }
      const candidates = (await deps.listPeerSessions({
        botAppId: req.workerAppId?.trim() || undefined,
        includeClosed: true,
      })).filter(s => s.sessionId === adoptId && (!req.workerAppId || s.larkAppId === req.workerAppId.trim()));
      if (closed) {
        throw new SuperAgentError(503, 'superagent_service_closed', 'Super-Agent 服务已关闭');
      }
      if (candidates.length === 0) {
        throw new SuperAgentError(404, 'session_not_found', `未找到可桥接的会话 ${adoptId}（请先运行 botmux superagent sessions 确认）`);
      }
      if (candidates.length > 1) {
        throw new SuperAgentError(409, 'ambiguous_session', `多个 Bot 存在会话 ${adoptId}，请附带 --worker-app <cli_...> 精确指定`);
      }
      const target = candidates[0]!;
      if (!isValidChatId(target.chatId)) {
        throw new SuperAgentError(400, 'invalid_target_session', `目标会话 ${adoptId} 缺少合法 chatId`);
      }
      const targetRoot = target.rootMessageId && isValidMessageId(target.rootMessageId) ? target.rootMessageId.trim() : undefined;
      if (target.larkAppId === deps.larkAppId && homeChatId && target.chatId === homeChatId && !targetRoot) {
        throw new SuperAgentError(400, 'cannot_adopt_router_session', '不能把全局 Router 主会话认领为子 Worker 工单');
      }
      // finalOnly 同样要求被认领的 Worker 不在来源会话：否则该会话的原生 final 会绕过
      // sa-relay 汇总直接出现在来源群。与 route --new 同一 fail-closed 约束。
      if (finalOnlyOrigin && target.chatId === effectiveOriginChatId) {
        throw new SuperAgentError(
          400,
          'final_only_requires_separate_worker_chat',
          `来源会话 ${effectiveOriginChatId} 启用了只交付最终结果，不能认领落在同一会话的 Worker ${adoptId}；请改认领带独立承载群的会话，或先把该会话迁移到独立群。`,
        );
      }

      const adoptedTitle = truncateField(
        req.title || target.title || target.chatName || `桥接会话 ${target.sessionId.slice(0, 8)}`,
        SUPERAGENT_LIMITS.maxTitleChars,
      ) || `桥接会话 ${target.sessionId.slice(0, 8)}`;
      const workerThreadId = targetRoot ? await tryResolveThreadId(targetRoot) : undefined;
      if (closed) {
        throw new SuperAgentError(503, 'superagent_service_closed', 'Super-Agent 服务已关闭');
      }
      const initialSubs: Array<{ kind: 'thread' | 'anchor_msg' | 'external'; chatId: string; refId: string }> = [];
      if (targetRoot) {
        initialSubs.push({ kind: 'thread', chatId: target.chatId, refId: targetRoot });
      }
      if (req.externalChatId?.trim() && req.externalRefId?.trim()) {
        initialSubs.push({
          kind: 'external',
          chatId: req.externalChatId.trim(),
          refId: req.externalRefId.trim(),
        });
      }
      const adopted = db.adoptWorkerBinding({
        routerAppId: deps.larkAppId,
        title: adoptedTitle,
        summary: truncateField(brief, SUPERAGENT_LIMITS.maxSummaryChars),
        originChatId: effectiveOriginChatId,
        ...(routeSourceMessageId ? { originMessageId: routeSourceMessageId } : {}),
        ownerOpenId: caller.ownerOpenId,
        workerAppId: target.larkAppId,
        workerChatId: target.chatId,
        ...(targetRoot ? { workerThreadRoot: targetRoot } : {}),
        ...(workerThreadId ? { workerThreadId } : {}),
        workerSessionId: target.sessionId,
        workingDir: req.workingDir ?? target.workingDir ?? caller.workingDir,
        initialSubscriptions: initialSubs,
        ...(req.externalRequestId?.trim() ? { externalRequestId: req.externalRequestId.trim() } : {}),
        ...(req.externalChatId?.trim() ? { externalChatId: req.externalChatId.trim() } : {}),
        ...(req.externalRefId?.trim() ? { externalThreadId: req.externalRefId.trim() } : {}),
        workerTurnId: ticketId => externalWorkerTurnId ?? `sa-adopt:${ticketId}:${ts}`,
        now: ts,
      });
      if (!adopted.ok) {
        throw new SuperAgentError(
          409,
          adopted.reason,
          adopted.reason === 'worker_bound_elsewhere'
            ? `该 Worker 已绑定到 Router ${adopted.routerAppId} 的 ${adopted.ticketId}，拒绝跨 Router 重复认领`
            : adopted.reason === 'external_turn_not_pending'
              ? '外部请求在认领期间已结算，已回滚本次工单与订阅'
              : `该 Worker 存在多个活跃工单绑定（${adopted.ticketId}），请先人工消解`,
        );
      }
      const ticket = adopted.ticket;
      const reusedTicket = adopted.reused;
      const adoptedExternalTurn = externalRequestId ? db.getExternalTurn(deps.larkAppId, externalRequestId) : undefined;
      const adoptTurnId = adoptedExternalTurn?.workerTurnId ?? externalWorkerTurnId ?? ticket.activeWorkerTurnId ?? `sa-adopt:${ticket.ticketId}:${ts}`;
      const adoptGeneration = adoptedExternalTurn?.workerGeneration ?? ticket.activeWorkerGeneration;

      const workerPrompt = [
        renderSuperAgentWorkerContextBlock(ticket),
        '',
        `[Super-Agent 中途桥接任务 | 工单 ${ticket.ticketId} | 来源入口：${effectiveOriginChatId}]`,
        '注意：本会话已被用户中途桥接接入新的排查/跟进请求，请结合本会话已有工作上下文继续处理；完成后调用 `botmux superagent relay` 回传结论（即使未手动调用，本轮结束后宿主也会自动将最终结论同步回来源入口）。',
        '',
        brief,
      ].join('\n');

      let sessionId: string | undefined = target.sessionId;
      try {
        const res = await deliverToTargetWorker({
          ticket,
          workerAppId: target.larkAppId,
          workerChatId: target.chatId,
          workerThreadRoot: targetRoot,
          workerSessionId: target.sessionId,
          turnId: adoptTurnId,
          prompt: workerPrompt,
          ownerOpenId: target.larkAppId === deps.larkAppId ? caller.ownerOpenId : undefined,
          workingDir: ticket.workingDir,
          routerSessionId: caller.sessionId,
          routerTurnId: caller.turnId ?? ticket.originMessageId ?? ticket.ticketId,
          requesterOpenId: caller.callerOpenId,
          ...(req.ownerEditDocumentId ? { ownerEditDocumentId: req.ownerEditDocumentId } : {}),
        });
        if (closed) {
          throw new SuperAgentError(503, 'superagent_service_closed', 'Super-Agent 服务已关闭');
        }
        if (res.sessionId) {
          sessionId = res.sessionId;
          db.updateWorkerSessionForTurn(
            deps.larkAppId,
            ticket.ticketId,
            adoptTurnId,
            adoptGeneration,
            res.sessionId,
            now(),
          );
        }
      } catch (err) {
        if (err instanceof SuperAgentError && err.code === 'superagent_service_closed') {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (!closed) {
          db.failTicketTurnIfCurrent(
            deps.larkAppId,
            ticket.ticketId,
            adoptTurnId,
            truncateField(`中途桥接投递失败：${msg}`, SUPERAGENT_LIMITS.maxSummaryChars),
            now(),
          );
        }
        throw new SuperAgentError(
          502,
          'worker_dispatch_failed',
          `已绑定工单 ${ticket.ticketId} 至已有会话 ${target.sessionId}，但投递失败：${msg}`,
        );
      }

      const latestTicket = db.getTicket(deps.larkAppId, ticket.ticketId) ?? ticket;
      const adoptedLabel = [target.botName ?? target.larkAppId, target.chatName ?? target.chatId].filter(Boolean).join(' · ');
      let receiptMessageId: string | undefined;
      if (target.chatId !== effectiveOriginChatId && !finalOnlyOrigin) {
        try {
          const fallbackText = `🔗 已中途桥接至已有工作会话（${adoptedLabel}）：**${latestTicket.ticketId} · ${latestTicket.title}**\n后续直接引用本消息或发送 \`#${latestTicket.ticketId} ...\` 即可零延迟直通。`;
          const cardJson = buildSuperAgentReceiptCard({
            ticket: latestTicket,
            mode: 'adopt',
            brief,
            brand: brand(),
            adoptedLabel,
          });
          receiptMessageId = await sendCardWithTextFallback(effectiveOriginChatId, cardJson, fallbackText);
          if (receiptMessageId && !closed) {
            db.subscribe(deps.larkAppId, latestTicket.ticketId, 'anchor_msg', effectiveOriginChatId, receiptMessageId, now());
          }
        } catch (err) {
          log('warn', `route --adopt-session receipt send failed for ${latestTicket.ticketId}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      await mirrorToWorkerSubThread(latestTicket, {
        label: '中途桥接',
        body: brief,
        skipIfSameChatAndRoot: { chatId: caller.chatId, rootId: caller.rootMessageId },
      });

      return {
        action: 'route',
        mode: 'adopt',
        reusedTicket,
        ticket: latestTicket,
        adoptedSession: target,
        ...(sessionId ? { sessionId } : {}),
        ...(receiptMessageId ? { receiptMessageId } : {}),
      };
    }

    if (req.isNew) {
      const title = truncateField(req.title, SUPERAGENT_LIMITS.maxTitleChars);
      const brief = (req.brief ?? req.message ?? '').trim();
      if (!title) throw new SuperAgentError(400, 'missing_title', 'route --new 必须提供 --title');
      if (!brief) throw new SuperAgentError(400, 'missing_brief', 'route --new 必须提供 --brief 或 --message');

      const workerAppId = req.workerAppId
        ? (isValidAppId(req.workerAppId) ? req.workerAppId.trim() : (() => { throw new SuperAgentError(400, 'invalid_worker_app', 'workerAppId 非法'); })())
        : (cfg.defaultWorkerAppId ?? deps.larkAppId);
      if (req.createGroup && req.workerChatId) {
        throw new SuperAgentError(400, 'conflicting_chat_options', '--new-group 与 --chat 不能同时指定');
      }
      const fallbackChatId = req.workerChatId
        ? (isValidChatId(req.workerChatId) ? req.workerChatId.trim() : (() => { throw new SuperAgentError(400, 'invalid_worker_chat', 'workerChatId 非法'); })())
        : (cfg.defaultWorkerChatId ?? effectiveOriginChatId);

      let workerChatId = fallbackChatId;
      let createdGroup = false;
      let createdGroupName: string | undefined;
      const warnings: string[] = [];

      if (req.createGroup) {
        const desiredName = truncateField(req.groupName ?? title, 60) || title;
        if (!deps.createWorkerGroup) {
          warnings.push(`create_group_unavailable: 未配置飞书建群能力，已回退到兜底群 ${fallbackChatId}`);
          log('warn', `route --new-group skipped (no createWorkerGroup), falling back to ${fallbackChatId}`);
        } else {
          try {
            const created = await deps.createWorkerGroup({
              name: desiredName,
              workerAppId,
              ownerOpenId: caller.ownerOpenId,
              ...(req.groupMode ? { chatMode: req.groupMode } : {}),
              uuid: randomUUID(),
            });
            if (!isValidChatId(created?.chatId)) {
              throw new Error(`invalid created chatId: ${String(created?.chatId ?? '')}`);
            }
            workerChatId = created.chatId.trim();
            createdGroup = true;
            createdGroupName = desiredName;
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            warnings.push(`create_group_failed: ${reason}（已回退到兜底群 ${fallbackChatId}）`);
            log('warn', `route --new-group failed (${reason}), falling back to ${fallbackChatId}`);
          }
        }
      }

      // finalOnly 的核心承诺是来源会话只收到 Router 汇总后的最终结果。若 Worker 承载群
      // 退化成来源会话本身（未配 defaultWorkerChatId、--chat 显式指向来源群，或建群失败
      // 回退到来源群），Worker 种子与原生 final 会绕过 sa-relay 守卫直接泄漏到来源会话。
      // 这里 fail closed：要求一个与来源不同的独立承载群，而不是静默破坏投递策略。
      if (finalOnlyOrigin && workerChatId === effectiveOriginChatId) {
        throw new SuperAgentError(
          400,
          'final_only_requires_separate_worker_chat',
          `来源会话 ${effectiveOriginChatId} 启用了只交付最终结果，Worker 不能落在同一会话；请配置 superAgent.defaultWorkerChatId、用 --chat 指定独立承载群，或用 --new-group 建群。`,
        );
      }

      // 1. 先在目标承载群发一条子线程种子消息，获得稳定的 threadRootId（并尝试读取飞书 omt_ 话题 ID）
      const briefPreview = truncateField(brief, 300);
      const seedText = [
        `🧵 [Super-Agent 子任务] ${title}`,
        ...(briefPreview ? [briefPreview] : []),
        `来源入口：${effectiveOriginChatId}`,
      ].join('\n');
      const threadRoot = await deps.sendText(workerChatId, seedText);
      const workerThreadId = await tryResolveThreadId(threadRoot);
      if (closed) {
        throw new SuperAgentError(503, 'superagent_service_closed', 'Super-Agent 服务已关闭');
      }
      const initialSubs: Array<{ kind: 'thread' | 'anchor_msg' | 'external'; chatId: string; refId: string }> = [
        { kind: 'thread', chatId: workerChatId, refId: threadRoot },
      ];
      if (workerChatId === effectiveOriginChatId && !finalOnlyOrigin) {
        initialSubs.push({ kind: 'anchor_msg', chatId: effectiveOriginChatId, refId: threadRoot });
      }
      if (req.externalChatId?.trim() && req.externalRefId?.trim()) {
        initialSubs.push({
          kind: 'external',
          chatId: req.externalChatId.trim(),
          refId: req.externalRefId.trim(),
        });
      }

      // 2. 原子建单 + 写初始订阅；external 全链路复用账本中的稳定 Worker token。
      const created = db.createTicketWithExternalBinding({
        routerAppId: deps.larkAppId,
        title,
        summary: truncateField(brief, SUPERAGENT_LIMITS.maxSummaryChars),
        status: 'running',
        originChatId: effectiveOriginChatId,
        ...(routeSourceMessageId ? { originMessageId: routeSourceMessageId } : {}),
        ownerOpenId: caller.ownerOpenId,
        workerAppId,
        workerChatId,
        workerThreadRoot: threadRoot,
        ...(workerThreadId ? { workerThreadId } : {}),
        workingDir: req.workingDir ?? caller.workingDir,
        initialSubscriptions: initialSubs,
        ...(req.externalRequestId?.trim() ? { externalRequestId: req.externalRequestId.trim() } : {}),
        ...(req.externalChatId?.trim() ? { externalChatId: req.externalChatId.trim() } : {}),
        ...(req.externalRefId?.trim() ? { externalThreadId: req.externalRefId.trim() } : {}),
        workerTurnId: ticketId => externalWorkerTurnId ?? `sa-init:${ticketId}:${ts}`,
        now: ts,
      });
      if (!created.ok) {
        throw new SuperAgentError(409, created.reason, '外部请求在建单期间已结算，已回滚本次工单与订阅');
      }
      const initialWorkerTurnId = externalWorkerTurnId ?? `sa-init:${created.ticket.ticketId}:${ts}`;
      const ticket = db.beginTicketTurn(deps.larkAppId, created.ticket.ticketId, initialWorkerTurnId) ?? created.ticket;

      // 3. 投递首轮任务给 Worker Thread
      const workerPrompt = [
        renderSuperAgentWorkerContextBlock(ticket),
        '',
        `[Super-Agent 派发任务 | 工单 ${ticket.ticketId} | 标题：${ticket.title}]`,
        brief,
      ].join('\n');

      let sessionId: string | undefined;
      try {
        const res = await deliverToTargetWorker({
          ticket,
          workerAppId,
          workerChatId,
          workerThreadRoot: threadRoot,
          turnId: initialWorkerTurnId,
          prompt: workerPrompt,
          ownerOpenId: workerAppId === deps.larkAppId ? caller.ownerOpenId : undefined,
          workingDir: ticket.workingDir,
          routerSessionId: caller.sessionId,
          routerTurnId: caller.turnId ?? ticket.originMessageId ?? ticket.ticketId,
          requesterOpenId: caller.callerOpenId,
          ...(req.ownerEditDocumentId ? { ownerEditDocumentId: req.ownerEditDocumentId } : {}),
        });
        sessionId = res.sessionId;
        if (closed) {
          throw new SuperAgentError(503, 'superagent_service_closed', 'Super-Agent 服务已关闭');
        }
        if (sessionId) {
          db.updateWorkerSessionForTurn(
            deps.larkAppId,
            ticket.ticketId,
            initialWorkerTurnId,
            ticket.activeWorkerGeneration,
            sessionId,
            now(),
          );
        }
      } catch (err) {
        if (err instanceof SuperAgentError && err.code === 'superagent_service_closed') {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (!closed) {
          db.failTicketTurnIfCurrent(
            deps.larkAppId,
            ticket.ticketId,
            initialWorkerTurnId,
            truncateField(`首次派发失败：${msg}`, SUPERAGENT_LIMITS.maxSummaryChars),
            now(),
          );
        }
        throw new SuperAgentError(
          502,
          'worker_dispatch_failed',
          `已创建工单 ${ticket.ticketId}（子线程 ${threadRoot}），但启动 Worker 失败：${msg}。可重试 \`botmux superagent route --ticket ${ticket.ticketId} --message ...\`。`,
        );
      }

      // 4. 在全局入口发带直达子话题链接的 JSON 2.0 回执卡（若种子本身不在全局入口），自动订阅为 anchor_msg
      let latestTicket = db.getTicket(deps.larkAppId, ticket.ticketId) ?? ticket;
      if (!latestTicket.workerThreadId) {
        const resolvedAfterSpawn = await tryResolveThreadId(threadRoot);
        if (resolvedAfterSpawn && !closed) {
          latestTicket = db.updateTicket(deps.larkAppId, ticket.ticketId, {
            workerThreadId: resolvedAfterSpawn,
            now: now(),
          }) ?? latestTicket;
        }
      }
      let receiptMessageId: string | undefined = !finalOnlyOrigin && workerChatId === effectiveOriginChatId ? threadRoot : undefined;
      if (workerChatId !== effectiveOriginChatId && !finalOnlyOrigin) {
        try {
          const fallbackText = createdGroup
            ? `🆕 已新建跟进群「${createdGroupName ?? latestTicket.title}」并路由工单 **${latestTicket.ticketId}** · ${latestTicket.title}\n后续直接**引用本消息**或发送 \`#${latestTicket.ticketId} ...\` 即可零延迟直通该子线程。`
            : `📌 已创建并路由至子线程 **${latestTicket.ticketId}** · ${latestTicket.title}\n后续直接**引用本消息**或发送 \`#${latestTicket.ticketId} ...\` 即可零延迟直通该子线程。`;
          const cardJson = buildSuperAgentReceiptCard({
            ticket: latestTicket,
            mode: 'new',
            brief,
            brand: brand(),
            createdGroup,
            groupName: createdGroupName,
          });
          receiptMessageId = await sendCardWithTextFallback(effectiveOriginChatId, cardJson, fallbackText);
          if (!closed) {
            db.subscribe(deps.larkAppId, latestTicket.ticketId, 'anchor_msg', effectiveOriginChatId, receiptMessageId, now());
          }
        } catch (err) {
          const receiptWarn = `receipt_post_failed: ${err instanceof Error ? err.message : String(err)}`;
          warnings.push(receiptWarn);
          log('warn', `ticket ${latestTicket.ticketId} receipt post failed: ${receiptWarn}`);
        }
      }

      const warning = warnings.length > 0 ? warnings.join('; ') : undefined;
      return {
        action: 'route',
        mode: 'new',
        ticket: latestTicket,
        threadRoot,
        createdGroup,
        ...(createdGroupName ? { groupName: createdGroupName } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(receiptMessageId ? { receiptMessageId } : {}),
        ...(warning ? { warning } : {}),
      };
    }

    // 路由到已有工单
    const ticketId = normalizeTicketId(req.ticketId);
    if (!ticketId) throw new SuperAgentError(400, 'invalid_ticket_id', '请提供合法的 --ticket <T-N> 或使用 --new 新建工单');
    const message = (req.message ?? req.brief ?? '').trim();
    if (!message) throw new SuperAgentError(400, 'missing_message', 'route --ticket 必须提供 --message');

    const ticket = db.getTicket(deps.larkAppId, ticketId);
    if (!ticket) throw new SuperAgentError(404, 'ticket_not_found', `未找到工单 ${ticketId}`);
    if (!isTicketReusableStatus(ticket.status)) {
      throw new SuperAgentError(409, 'ticket_not_active', `工单 ${ticketId} 已关闭（${ticket.status}），无法继续路由，请使用 --new 新建工单`);
    }
    if (!isTicketBoundToWorker(ticket)) {
      throw new SuperAgentError(409, 'ticket_unbound', `工单 ${ticketId} 未绑定 Worker Thread`);
    }
    // 已有工单的来源以工单自身持久化的 origin 为准：unified 的 routerState.lastOrigin
    // 可能已被另一个会话覆盖，若沿用 effectiveOrigin 会把 A 工单的回执发到 B、并把 B 的
    // originMessageId 写回 A。仅当显式传 --origin-chat 时才改来源。
    const explicitOriginChatId = req.originChatId ? effectiveOriginChatId : undefined;
    const ticketOriginChatId = explicitOriginChatId ?? ticket.originChatId ?? effectiveOriginChatId;
    // 来源消息分三种：显式改来源用新来源消息；外部 Slow Path 续单必须用 external:<requestId>
    // 作为一条新原始消息链（markRoutedIfActive 据此 startsNewChain 重置 Handback 预算），
    // 不能沿用工单旧 originMessageId，否则新外部请求首次 Handback 就撞 handback_limit_exceeded；
    // 只有普通 unified 续单才保留工单自身锚点，避免被 lastOrigin 的别的会话污染。
    const isExternalContinuation = Boolean(req.externalRequestId?.trim());
    const ticketOriginMessageId = (explicitOriginChatId || isExternalContinuation)
      ? routeSourceMessageId
      : (ticket.originMessageId ?? undefined);
    const ticketFinalOnly = isFinalOnlyOrigin(cfg, ticketOriginChatId);
    // finalOnly 对存量同源工单同样 fail-closed：该工单的 Worker 落在来源会话时，
    // 追问的原生 final 仍会绕过 sa-relay 汇总直接泄漏。需把 Worker 迁到独立承载群后再续路由。
    if (ticketFinalOnly && ticket.workerChatId === ticketOriginChatId) {
      throw new SuperAgentError(
        400,
        'final_only_requires_separate_worker_chat',
        `工单 ${ticketId} 的 Worker 落在来源会话 ${ticketOriginChatId}，与只交付最终结果不兼容；请用独立 Worker 承载群新建/迁移工单后再路由。`,
      );
    }

    const routeTurnId = externalWorkerTurnId ?? `sa-route:${ticket.ticketId}:${ts}`;
    let turnGeneration: number;
    if (req.externalRequestId?.trim()) {
      const bound = bindExternalRequestOrThrow(req, ticket.ticketId, now(), routeTurnId)!;
      if (bound.workerGeneration === undefined) {
        throw new SuperAgentError(409, 'worker_turn_claim_failed', `工单 ${ticketId} 无法分配持久 Worker 回合代际`);
      }
      turnGeneration = bound.workerGeneration;
    } else {
      const claimed = db.beginTicketTurn(deps.larkAppId, ticket.ticketId, routeTurnId);
      if (!claimed) throw new SuperAgentError(409, 'ticket_not_active', `工单 ${ticketId} 已关闭，无法继续路由`);
      turnGeneration = claimed.activeWorkerGeneration;
    }

    const workerAppId = ticket.workerAppId ?? deps.larkAppId;
    const prompt = [
      `[Super-Agent 路由追问 | 工单 ${ticket.ticketId}（${ticket.title}）]`,
      message,
      '',
      `（完成后请运行 \`botmux superagent relay --ticket ${ticket.ticketId} --status completed "<结论>"\` 回传全局入口；若不属于本工单请运行 \`botmux superagent handback --ticket ${ticket.ticketId} --reason "<原因>" --message "<原文>"\`。）`,
    ].join('\n');

    let res: { sessionId?: string; created?: boolean };
    try {
      res = await deliverToTargetWorker({
        ticket,
        workerAppId,
        workerChatId: ticket.workerChatId!,
        workerThreadRoot: ticket.workerThreadRoot,
        workerSessionId: ticket.workerSessionId,
        turnId: routeTurnId,
        prompt,
        ownerOpenId: workerAppId === deps.larkAppId ? (caller.ownerOpenId ?? ticket.ownerOpenId) : undefined,
        routerSessionId: caller.sessionId,
        routerTurnId: caller.turnId ?? ticket.originMessageId ?? ticket.ticketId,
        requesterOpenId: caller.callerOpenId,
        ...(req.ownerEditDocumentId ? { ownerEditDocumentId: req.ownerEditDocumentId } : {}),
      });
      if (closed) {
        throw new SuperAgentError(503, 'superagent_service_closed', 'Super-Agent 服务已关闭');
      }
    } catch (err) {
      if (err instanceof SuperAgentError && err.code === 'superagent_service_closed') {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (!closed) {
        const failedAt = now();
        db.failTicketTurnIfCurrent(
          deps.larkAppId,
          ticket.ticketId,
          routeTurnId,
          truncateField(`追问投递失败：${msg}`, SUPERAGENT_LIMITS.maxSummaryChars),
          failedAt,
        );
        if (externalRequestId) {
          const extTurn = db.getExternalTurn(deps.larkAppId, externalRequestId);
          if (extTurn && extTurn.status === 'pending') {
            db.settleExternalTurn(deps.larkAppId, externalRequestId, 'failed', {
              error: truncateField(`worker_dispatch_failed: ${msg}`, 500),
              ticketId: ticket.ticketId,
              now: failedAt,
            });
          }
        }
      }
      throw new SuperAgentError(
        502,
        'worker_dispatch_failed',
        `路由追问到工单 ${ticket.ticketId} 失败：${msg}`,
      );
    }

    const updated = db.markRoutedIfActive(deps.larkAppId, ticket.ticketId, {
      ...(res.sessionId ? { workerSessionId: res.sessionId } : {}),
      ...(explicitOriginChatId ? { originChatId: explicitOriginChatId } : {}),
      // 未显式改来源时回写工单自身的 originMessageId（等值 no-op），绝不用 unified
      // lastOrigin 的消息 id 污染本工单；显式改来源时才写新来源消息。
      ...(ticketOriginMessageId ? { sourceMessageId: ticketOriginMessageId } : {}),
      workerTurnId: routeTurnId,
      workerGeneration: turnGeneration,
      allowDoneReopen: true,
      now: now(),
    });
    if (!updated) {
      throw new SuperAgentError(409, 'stale_worker_turn', `工单 ${ticketId} 已关闭或已被更新回合接管，停止旧回合回执与订阅变更`);
    }
    if (req.externalChatId?.trim() && req.externalRefId?.trim()) {
      db.subscribe(deps.larkAppId, updated.ticketId, 'external', req.externalChatId.trim(), req.externalRefId.trim(), now());
    }

    await mirrorToWorkerSubThread(updated, {
      label: 'Router 追投',
      body: message,
    });

    let receiptMessageId: string | undefined;
    if (!ticketFinalOnly) {
      try {
        const fallbackText = `↪ 已路由追问到 **${updated.ticketId}** · ${updated.title}（后续引用本消息可直接免推理直通）。`;
        const cardJson = buildSuperAgentReceiptCard({
          ticket: updated,
          mode: 'existing',
          brief: message,
          brand: brand(),
        });
        receiptMessageId = await sendCardWithTextFallback(ticketOriginChatId, cardJson, fallbackText);
        if (!closed) {
          db.subscribe(deps.larkAppId, updated.ticketId, 'anchor_msg', ticketOriginChatId, receiptMessageId, now());
        }
      } catch { /* best-effort receipt */ }
    }

    return {
      action: 'route',
      mode: 'existing',
      ticket: updated,
      ...(res.sessionId ? { sessionId: res.sessionId } : {}),
      ...(receiptMessageId ? { receiptMessageId } : {}),
    };
  }

  function isInternalRelayReceiptId(globalMessageId: string | undefined): boolean {
    return typeof globalMessageId === 'string' && globalMessageId.startsWith('internal-router:');
  }

  /** 已接受旧提示后再降级为较早回合时，用独立 turnId 补发更正，避免被旧 turnId 的会话收据去重。 */
  function internalCompletionCorrectionTurnId(turnId: string): string {
    return `sa-relay-stale:${turnId}`;
  }

  function buildInternalCompletionCorrectionPrompt(prompt: string): string {
    const downgraded = prompt.replace('staleTurn: false', 'staleTurn: true（较早回合）');
    if (downgraded.includes('本条是对同一完成事件的更正')) return downgraded;
    return `${downgraded}\n- 本条是对同一完成事件的更正：此前若已收到该工单同一回传的旧提示，旧提示均已过时，不得再按旧提示把结果当作当前结论交付；只按本条 staleTurn=true 规则留痕或静默。`;
  }

  async function trySendFailureNotice(noticeKey: string): Promise<void> {
    if (closed || !deps.notifyOwner) return;
    const db = getStore();
    const claimedAt = now();
    if (!db.claimFailureNotice(deps.larkAppId, noticeKey, claimedAt)) return;
    const notice = db.getFailureNotice(deps.larkAppId, noticeKey);
    if (!notice) return;
    try {
      const sent = await deps.notifyOwner(notice.content);
      if (closed) return;
      if (!sent) {
        const failedAt = now();
        db.rescheduleFailureNotice(
          deps.larkAppId,
          noticeKey,
          'owner_notify_unavailable',
          failedAt + SUPERAGENT_LIMITS.internalCompletionRetryDelayMs,
          failedAt,
        );
        log('warn', `finalOnly failure notice not delivered (${noticeKey}); owner channel unavailable, will retry`);
        return;
      }
      db.markFailureNoticeSent(deps.larkAppId, noticeKey, now());
    } catch (err) {
      if (closed) return;
      const failedAt = now();
      db.rescheduleFailureNotice(
        deps.larkAppId,
        noticeKey,
        truncateField(err instanceof Error ? err.message : String(err), 500),
        failedAt + SUPERAGENT_LIMITS.internalCompletionRetryDelayMs,
        failedAt,
      );
      log('warn', `finalOnly failure notice failed (${noticeKey}); will retry: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function notifyFinalOnlyFailureOnce(key: string, content: string): Promise<void> {
    if (closed || !deps.notifyOwner) return;
    const db = getStore();
    const ts = now();
    const notice = db.recordFailureNoticePending({
      routerAppId: deps.larkAppId,
      noticeKey: key,
      content,
      nextAttemptAt: ts,
      now: ts,
    });
    if (notice.status === 'sent') return;
    await trySendFailureNotice(key);
  }

  async function notifyInternalSyncFailureOnce(record: {
    turnId: string;
    ticketId: string;
    stale: boolean;
  }): Promise<void> {
    if (closed) return;
    if (!deps.notifyOwner) {
      log('warn', `internal completion ${record.ticketId} failed permanently; owner failure channel unavailable`);
      return;
    }
    const db = getStore();
    if (!db.claimInternalCompletionNotice(deps.larkAppId, record.turnId, now())) return;
    try {
      const sent = await deps.notifyOwner(formatInternalCompletionFailureNotice(record.stale));
      if (closed) return;
      if (!sent) {
        const failedAt = now();
        db.releaseInternalCompletionNotice(
          deps.larkAppId,
          record.turnId,
          failedAt + SUPERAGENT_LIMITS.internalCompletionRetryDelayMs,
          failedAt,
        );
        log('warn', `internal completion failure notice not delivered for ${record.ticketId}; owner channel unavailable, will retry`);
      }
    } catch (err) {
      if (closed) return;
      const failedAt = now();
      db.releaseInternalCompletionNotice(
        deps.larkAppId,
        record.turnId,
        failedAt + SUPERAGENT_LIMITS.internalCompletionRetryDelayMs,
        failedAt,
      );
      log('warn', `internal completion failure notice failed for ${record.ticketId}; will retry: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function completeRelayDelivery(
    ticket: SuperAgentTicket,
    content: string,
    globalMessageId: string | undefined,
    workerTurnId: string | undefined,
    nowMs: number,
  ): void {
    const db = getStore();
    // 这些完成步骤均可重复执行：receipt 已提交但任一半步崩溃时，重试必须补齐，
    // 不能因 deduplicated 提前返回而让 external 请求永久 pending。
    if (isTicketReusableStatus(ticket.status) && globalMessageId && !isInternalRelayReceiptId(globalMessageId)) {
      db.subscribe(deps.larkAppId, ticket.ticketId, 'anchor_msg', ticket.originChatId, globalMessageId, nowMs);
    }
    if (workerTurnId) {
      db.settlePendingExternalTurnsForTicket(deps.larkAppId, ticket.ticketId, content, workerTurnId, nowMs);
    }
  }

  async function executeRelayAsRouter(
    req: SuperAgentCliRequest,
    context: { workerAppId?: string; workerChatId?: string; workerThreadRoot?: string; workerTurnId?: string; workerSessionId?: string },
  ): Promise<Record<string, unknown>> {
    const cfg = deps.getConfig();
    const db = getStore();
    const ts = now();
    const explicitId = req.ticketId ? normalizeTicketId(req.ticketId) : null;
    let ticket = explicitId ? db.getTicket(deps.larkAppId, explicitId) : undefined;
    if (!ticket && context.workerAppId && context.workerChatId && context.workerThreadRoot) {
      const candidate = db.findTicketByWorkerThread(
        context.workerAppId,
        context.workerChatId,
        context.workerThreadRoot,
        { includeClosed: true },
      );
      if (candidate && candidate.routerAppId === deps.larkAppId) ticket = candidate;
    }
    if (!ticket) {
      throw new SuperAgentError(404, 'ticket_not_found', `未找到工单 ${req.ticketId ?? '(当前子线程)'}`);
    }

    // 必须在截断前校验原始输入：超长纯 Unicode 空白（如 20001 个 NBSP）截断后会追加省略号，
    // 再 trim 就变成非空，从而把纯空白工单误完成。trim 覆盖 NBSP/U+3000/VT/FF 等。
    const rawMessage = req.message ?? req.summary ?? '';
    if (!rawMessage.trim()) throw new SuperAgentError(400, 'missing_message', 'relay 必须提供回传内容');
    // answerText 是跨通道的规范正文（external reply_text / 摘要 / 文本兜底），各恢复路径必须一致，
    // 只做字符上限与结构归一化；飞书卡片的 30KB 字节拟合在下方单独得到 cardContent。
    const answerText = truncateMarkdown(rawMessage, SUPERAGENT_LIMITS.maxRelayContentChars);

    const mappedStatus = mapRelayStatusToTicketStatus(req.status);
    if (req.status && !mappedStatus) {
      throw new SuperAgentError(400, 'invalid_relay_status', `不支持的 relay 状态：${String(req.status)}`);
    }
    const relayTurnId = req.workerTurnId ?? context.workerTurnId;
    const relaySessionId = context.workerSessionId;
    const priorReceipt = relayTurnId && relaySessionId
      ? db.getRelayReceipt(deps.larkAppId, relaySessionId, relayTurnId)
      : undefined;
    if (priorReceipt) {
      // 恢复路径不重发卡，但必须用与首轮完全相同的规范正文结算 external，避免半步崩溃前后 reply_text 不一致。
      const priorInternal = isInternalRelayReceiptId(priorReceipt.globalMessageId);
      const priorLateClose = priorReceipt.globalMessageId.startsWith('internal-router:late-close:');
      completeRelayDelivery(ticket, answerText, priorReceipt.globalMessageId, relayTurnId, ts);
      if (priorLateClose) {
        // 关闭后迟到回传已留痕：重放只返回同一结论，不再发子话题镜像卡。
        return {
          action: 'relay',
          ticket,
          globalChatId: ticket.originChatId,
          lateAfterClose: true,
          ignored: true,
          ignoredReason: 'ticket_closed',
          globalMessageId: '',
          anchorSubscribed: false,
          deduplicated: true,
          ...(ticket.activeWorkerTurnId && ticket.activeWorkerTurnId !== relayTurnId ? { staleTurn: true } : {}),
        };
      }
      return {
        action: 'relay',
        ticket,
        globalChatId: ticket.originChatId,
        ...(priorInternal
          ? { internalCompletion: true, globalMessageId: '' }
          : { globalMessageId: priorReceipt.globalMessageId }),
        anchorSubscribed: !priorInternal && isTicketReusableStatus(ticket.status),
        deduplicated: true,
        ...(ticket.activeWorkerTurnId && ticket.activeWorkerTurnId !== relayTurnId ? { staleTurn: true } : {}),
      };
    }
    let resolvedThreadId = ticket.workerThreadId;
    if (!resolvedThreadId && ticket.workerThreadRoot) {
      resolvedThreadId = await tryResolveThreadId(ticket.workerThreadRoot);
      if (closed) {
        throw new SuperAgentError(503, 'superagent_service_closed', 'Super-Agent 服务已关闭');
      }
    }
    const application = db.applyRelayForTurn(deps.larkAppId, ticket.ticketId, {
      ...(relayTurnId ? { workerTurnId: relayTurnId } : {}),
      ...(mappedStatus ? { status: mappedStatus } : {}),
      summary: truncateField(answerText, SUPERAGENT_LIMITS.maxSummaryChars),
      ...(resolvedThreadId && !ticket.workerThreadId ? { workerThreadId: resolvedThreadId } : {}),
      now: ts,
    });
    if (!application) throw new SuperAgentError(404, 'ticket_not_found', `未找到工单 ${ticket.ticketId}`);
    if (application.turnRequired) {
      throw new SuperAgentError(409, 'worker_turn_required', `工单 ${ticket.ticketId} 已启用回合代际，relay 必须携带当前 Worker turnId`);
    }
    const updated = application.ticket;
    const staleTurn = application.stale;
    const finalOnly = isFinalOnlyOrigin(cfg, updated.originChatId);
    const enabledCfg = cfg?.enabled === true ? cfg : undefined;

    const statusBadge = staleTurn
      ? '↩ 较早回合回传'
      : req.status === 'completed' || mappedStatus === 'done'
      ? '✅ 完成'
      : req.status === 'blocked' || req.status === 'failed' || mappedStatus === 'waiting'
        ? '⏸ 需关注'
        : '🔄 进展';

    const relayUuid = relayTurnId && relaySessionId
      ? stableSuperAgentUuid(['relay', deps.larkAppId, relaySessionId, relayTurnId])
      : undefined;
    // 字符上限不等于飞书 30KB 请求体预算：中文/emoji/转义会让实际请求体翻倍，
    // 超预算会被拒并降级纯文本、重新丢失 Markdown。用真实序列化尺子把「卡片正文」压到预算内。
    // 注意这只影响卡片展示；external reply_text 仍用完整的 answerText，保证崩溃恢复一致。
    const cardContent = fitMarkdownToCardWire({
      content: answerText,
      chatId: updated.originChatId,
      uuid: relayUuid,
      // 留 1KB 给子话题镜像卡与主卡的页脚/标题差异及信封波动，避免镜像卡贴顶超预算。
      maxBytes: TURN_REPLY_CARD_MAX_BYTES - 1024,
      renderCard: (fitted) => buildSuperAgentRelayCard({
        ticket: updated,
        status: req.status,
        content: fitted,
        brand: brand(),
        autoRelay: req.autoRelay === true,
        stale: staleTurn,
      }),
    });

    const sendVisibleRelayCard = async (): Promise<string> => {
      const fallbackText = [
        `[${updated.ticketId} · ${updated.title}] ${statusBadge}`,
        answerText,
        '',
        `（直接**引用本消息**或发送 \`#${updated.ticketId} ...\` 可直通回该子线程）`,
      ].join('\n');
      const cardJson = buildSuperAgentRelayCard({
        ticket: updated,
        status: req.status,
        content: cardContent,
        brand: brand(),
        autoRelay: req.autoRelay === true,
        stale: staleTurn,
      });
      return sendCardWithTextFallback(updated.originChatId, cardJson, fallbackText, relayUuid);
    };

    if (finalOnly && updated.status === 'closed') {
      // 人工关闭优先：迟到回传只保留工单摘要历史与子话题镜像留痕，不向 Router 注入会被当作当前结论的完成事件，
      // 也不向只交付最终结果的来源会话发卡。
      if (!req.autoRelay && (!staleTurn || Boolean(relayTurnId))) {
        noteExplicitCallback(deps.larkAppId, updated.ticketId, ts, relayTurnId);
      }
      completeRelayDelivery(updated, answerText, undefined, relayTurnId, ts);
      // 用稳定身份落 receipt + 稳定飞书 uuid，保证跨进程/响应丢失重放只留痕一次，不重复发镜像卡。
      const lateCloseReceiptId = relayTurnId
        ? `internal-router:late-close:${relayTurnId}`
        : undefined;
      const lateCloseUuid = relayTurnId && relaySessionId
        ? stableSuperAgentUuid(['late-close-mirror', deps.larkAppId, relaySessionId, relayTurnId])
        : undefined;
      let mirrorMessageId: string | undefined;
      if (!req.autoRelay && updated.workerThreadRoot && updated.workerChatId && updated.workerChatId !== updated.originChatId) {
        const mirrorCardJson = buildSuperAgentRelayMirrorCard({
          ticket: updated,
          status: req.status,
          content: cardContent,
          stale: staleTurn,
          lateAfterClose: true,
        });
        const mirrorFallbackText = `📝 [迟到回传已留痕 · ${updated.ticketId}] ${statusBadge}\n${answerText}\n（工单已人工关闭，结果仅保留历史记录，未向 Router 注入完成事件、未向来源会话发卡）`;
        mirrorMessageId = await replyCardWithTextFallback(
          updated.workerThreadRoot,
          mirrorCardJson,
          mirrorFallbackText,
          true,
          lateCloseUuid,
        ).catch(err => {
          log('warn', `late-after-close mirror to sub-thread ${updated.ticketId} failed: ${err instanceof Error ? err.message : String(err)}`);
          return undefined;
        });
      }
      if (!closed && relayTurnId && relaySessionId && lateCloseReceiptId) {
        try {
          db.recordRelayReceipt({
            routerAppId: deps.larkAppId,
            sessionId: relaySessionId,
            turnId: relayTurnId,
            ticketId: updated.ticketId,
            kind: req.autoRelay === true ? 'auto' : 'explicit',
            globalMessageId: lateCloseReceiptId,
            createdAt: ts,
          });
        } catch (error) {
          log('warn', `late-after-close receipt record failed for ${updated.ticketId}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return {
        action: 'relay',
        ticket: updated,
        globalChatId: updated.originChatId,
        lateAfterClose: true,
        ignored: true,
        ignoredReason: 'ticket_closed',
        ...(mirrorMessageId ? { mirrorMessageId } : {}),
        globalMessageId: '',
        anchorSubscribed: false,
        staleTurn,
      };
    }

    let globalMessageId: string | undefined;
    let internalCompletion = false;
    let internalSyncFailed = false;
    let internalTurnId: string | undefined;
    if (finalOnly && enabledCfg) {
      // 只交付最终结果：不向来源会话发卡，改为向 Router 会话注入结构化内部完成事件。
      // 先注入成功再落 receipt；注入用稳定 sa-* turnId 幂等，失败则保留可恢复记录并后台重试，
      // 绝不回退原始回传卡片（否则会把 Worker 原文/路径/较早回合重新发到只交付最终结果的入口）。
      const unified = isUnifiedRouterMode(enabledCfg);
      const routerTargetChatId = unified
        ? resolveUnifiedHomeChatId(enabledCfg, db.getRouterState(deps.larkAppId), updated.originChatId)
        : updated.originChatId;
      // 无 turnId 的 legacy 回传也必须使用稳定幂等键：用来源/内容派生而非当前时间，
      // 这样模糊失败重试与重复回传都落在同一内部事件身份上。
      const stableTurnKey = relayTurnId ?? `legacy-${createHash('sha256').update(JSON.stringify([
        deps.larkAppId,
        updated.ticketId,
        relaySessionId ?? '',
        req.status ?? '',
        staleTurn,
        answerText,
      ])).digest('hex').slice(0, 24)}`;
      internalTurnId = `sa-relay:${deps.larkAppId}:${updated.ticketId}:${relaySessionId ?? 'nosess'}:${stableTurnKey}`;
      const sessionTitle = unified ? 'Super-Agent 全局唯一路由' : 'Super-Agent 全局路由';
      const internalPrompt = formatInternalCompletionRouterPrompt({
        ticket: updated,
        content: answerText,
        ...(req.status ? { status: req.status } : {}),
        autoRelay: req.autoRelay === true,
        stale: staleTurn,
        ...(context.workerAppId ? { workerAppId: context.workerAppId } : {}),
        ...(context.workerChatId ? { workerChatId: context.workerChatId } : {}),
        ...(context.workerThreadRoot ? { workerThreadRoot: context.workerThreadRoot } : {}),
        ...(relayTurnId ? { workerTurnId: relayTurnId } : {}),
        originChatId: updated.originChatId,
      });
      const existingCompletion = db.getInternalCompletion(deps.larkAppId, internalTurnId);
      if (existingCompletion?.status === 'delivered') {
        // 同一稳定身份已成功同步过（legacy 无 receipt 路径也靠这里去重），不再重复注入。
        globalMessageId = `internal-router:${internalTurnId}`;
        internalCompletion = true;
      } else if (activeInternalCompletions.has(internalTurnId)) {
        // 同一 internalTurnId 正在 recoverStale 或并发 relay 中投递，互斥跳过避免重复注入。
        internalCompletion = true;
        internalSyncFailed = true;
      } else {
        // pending 记录若在恢复前已因新回合降级，或已标记 corrective，则必须继续用独立更正身份投递，
        // 不能拿原 turnId 重投而被已接受的旧提示收据静默去重。
        const downgradedExisting = Boolean(existingCompletion && !existingCompletion.stale && staleTurn);
        const useCorrection = existingCompletion?.corrective === true || downgradedExisting;
        const deliveryPrompt = existingCompletion?.corrective === true
          ? existingCompletion.prompt
          : downgradedExisting
            ? buildInternalCompletionCorrectionPrompt(existingCompletion!.prompt)
            : internalPrompt;
        const deliveryTurnId = useCorrection
          ? internalCompletionCorrectionTurnId(internalTurnId)
          : internalTurnId;
        if (downgradedExisting && existingCompletion?.status === 'pending') {
          db.markInternalCompletionStale(deps.larkAppId, internalTurnId, deliveryPrompt, ts);
        }
        activeInternalCompletions.add(internalTurnId);
        try {
          if (await isUnsupportedUnifiedHome(enabledCfg, routerTargetChatId, unified ? 'group' : undefined)) {
            throw new Error('router_home_mode_unsupported');
          }
          if (closed) {
            throw new SuperAgentError(503, 'superagent_service_closed', 'Super-Agent 服务已关闭');
          }
          await deps.deliverLocalRouterTurn({
            chatId: routerTargetChatId,
            turnId: deliveryTurnId,
            prompt: deliveryPrompt,
            ...(updated.ownerOpenId ? { ownerOpenId: updated.ownerOpenId } : {}),
            sessionTitle,
            queueAfterActiveTurn: true,
          });
          if (closed) {
            throw new SuperAgentError(503, 'superagent_service_closed', 'Super-Agent 服务已关闭');
          }
          const postDeliverTicket = db.getTicket(deps.larkAppId, updated.ticketId);
          if (!postDeliverTicket || postDeliverTicket.status === 'closed') {
            const reason = postDeliverTicket ? 'ticket_closed' : 'ticket_not_found';
            db.markInternalCompletionCancelled(deps.larkAppId, internalTurnId, reason, now());
            if (!req.autoRelay && (!staleTurn || Boolean(relayTurnId))) {
              noteExplicitCallback(deps.larkAppId, updated.ticketId, ts, relayTurnId);
            }
            return {
              action: 'relay',
              ticket: postDeliverTicket ?? updated,
              globalChatId: updated.originChatId,
              lateAfterClose: true,
              ignored: true,
              ignoredReason: 'ticket_closed',
              globalMessageId: '',
              anchorSubscribed: false,
              staleTurn,
            };
          }
          globalMessageId = `internal-router:${internalTurnId}`;
          internalCompletion = true;
          db.recordInternalCompletionDelivered({
            routerAppId: deps.larkAppId,
            turnId: internalTurnId,
            ticketId: updated.ticketId,
            originChatId: updated.originChatId,
            targetChatId: routerTargetChatId,
            prompt: deliveryPrompt,
            stale: useCorrection ? true : staleTurn,
            corrective: useCorrection,
            ...(updated.ownerOpenId ? { ownerOpenId: updated.ownerOpenId } : {}),
            sessionTitle,
            ...(relaySessionId ? { workerSessionId: relaySessionId } : {}),
            ...(relayTurnId ? { workerTurnId: relayTurnId } : {}),
            receiptKind: req.autoRelay === true ? 'auto' : 'explicit',
            now: ts,
          });
        } catch (err) {
          if (err instanceof SuperAgentError && err.code === 'superagent_service_closed') {
            throw err;
          }
          if (closed) {
            throw new SuperAgentError(503, 'superagent_service_closed', 'Super-Agent 服务已关闭');
          }
          const errorText = err instanceof Error ? err.message : String(err);
          log('warn', `internal completion event failed for ${updated.ticketId}; retained for internal retry: ${errorText}`);
          const record = db.recordInternalCompletionPending({
            routerAppId: deps.larkAppId,
            turnId: internalTurnId,
            ticketId: updated.ticketId,
            originChatId: updated.originChatId,
            targetChatId: routerTargetChatId,
            prompt: deliveryPrompt,
            stale: useCorrection ? true : staleTurn,
            corrective: useCorrection,
            ...(updated.ownerOpenId ? { ownerOpenId: updated.ownerOpenId } : {}),
            sessionTitle,
            ...(relaySessionId ? { workerSessionId: relaySessionId } : {}),
            ...(relayTurnId ? { workerTurnId: relayTurnId } : {}),
            receiptKind: req.autoRelay === true ? 'auto' : 'explicit',
            error: truncateField(errorText, 500),
            nextAttemptAt: ts + SUPERAGENT_LIMITS.internalCompletionRetryDelayMs,
            now: ts,
          });
          if (record.status === 'delivered') {
            // 之前同一 turnId 已成功注入过；本次重复投递失败不能把已交付结果重新标成待重试。
            globalMessageId = `internal-router:${internalTurnId}`;
            internalCompletion = true;
          } else {
            if (record.attempts >= SUPERAGENT_LIMITS.internalCompletionMaxAttempts) {
              // 内联计数已到上限：先终态化为 failed，避免记录仍是 pending 被恢复清扫再注入一次，
              // 再发 Owner 告警（claim 只允许 pending/failed，failed 行可认领）。
              db.markInternalCompletionExhausted(deps.larkAppId, internalTurnId, errorText, ts);
              // 行已在库中终态化为 failed；claim 以 DB 状态为准（允许 pending/failed）。
              await notifyInternalSyncFailureOnce(record);
            }
            internalCompletion = true;
            internalSyncFailed = true;
          }
        } finally {
          activeInternalCompletions.delete(internalTurnId);
        }
      }
    } else {
      globalMessageId = await sendVisibleRelayCard();
      if (closed) {
        throw new SuperAgentError(503, 'superagent_service_closed', 'Super-Agent 服务已关闭');
      }
    }

    if (internalSyncFailed) {
      // 结果已由 applyRelayForTurn 落库并完整保留在 sa_internal_completions；不写假 receipt/anchor，
      // 保留既有 explicit 回调去重与 external 结算，后续由恢复清扫按同一 turnId 幂等补注入。
      if (!req.autoRelay && (!staleTurn || Boolean(relayTurnId))) {
        noteExplicitCallback(deps.larkAppId, updated.ticketId, ts, relayTurnId);
      }
      if (!closed) {
        completeRelayDelivery(updated, answerText, undefined, relayTurnId, ts);
      }
      return {
        action: 'relay',
        ticket: updated,
        globalChatId: updated.originChatId,
        internalCompletion: true,
        internalSyncPending: true,
        globalMessageId: '',
        anchorSubscribed: false,
        staleTurn,
      };
    }
    if (!globalMessageId) {
      throw new SuperAgentError(500, 'relay_delivery_missing', `工单 ${updated.ticketId} 回传未产生有效投递结果`);
    }

    const recordedReceipt = relayTurnId && relaySessionId
      ? db.recordRelayReceipt({
          routerAppId: deps.larkAppId,
          sessionId: relaySessionId,
          turnId: relayTurnId,
          ticketId: updated.ticketId,
          kind: req.autoRelay === true ? 'auto' : 'explicit',
          globalMessageId,
          createdAt: ts,
        })
      : undefined;
    if (recordedReceipt && !recordedReceipt.created) {
      const receiptInternal = isInternalRelayReceiptId(recordedReceipt.receipt.globalMessageId);
      completeRelayDelivery(updated, answerText, recordedReceipt.receipt.globalMessageId, relayTurnId, ts);
      return {
        action: 'relay',
        ticket: updated,
        globalChatId: updated.originChatId,
        ...(receiptInternal
          ? { internalCompletion: true, globalMessageId: '' }
          : { globalMessageId: recordedReceipt.receipt.globalMessageId }),
        anchorSubscribed: !receiptInternal && isTicketReusableStatus(updated.status),
        deduplicated: true,
        staleTurn,
      };
    }
    if (!req.autoRelay && (!staleTurn || Boolean(relayTurnId))) {
      noteExplicitCallback(deps.larkAppId, updated.ticketId, ts, relayTurnId);
    }
    // 闭环关键：回传消息立即登记为 anchor_msg（抑制态不登记假 id），并按精确 Worker turn 结算 external 请求。
    completeRelayDelivery(updated, answerText, globalMessageId, relayTurnId, ts);

    // 双向可见性：子话题在不同群且非宿主自动兜底（Worker 自己已在子话题发过 final 正文）时，同步在子话题内镜像展示完整回传卡
    let mirrorMessageId: string | undefined;
    if (!req.autoRelay && updated.workerThreadRoot && updated.workerChatId && updated.workerChatId !== updated.originChatId) {
      const mirrorCardJson = buildSuperAgentRelayMirrorCard({
        ticket: updated,
        status: req.status,
        content: cardContent,
        stale: staleTurn,
        ...(internalCompletion ? { internal: true } : { globalMessageId }),
      });
      const mirrorFallbackText = internalCompletion
        ? `📥 [已内部同步给 Router · ${updated.ticketId}] ${statusBadge}\n${answerText}\n（来源会话 ${updated.originChatId} 启用只交付最终结果，未展示回传卡片；等待 Root 汇总）`
        : `📤 [已回传主入口 · ${updated.ticketId}] ${statusBadge}\n${answerText}\n（主入口 ${updated.originChatId}，消息 ${globalMessageId}）`;
      mirrorMessageId = await replyCardWithTextFallback(
        updated.workerThreadRoot,
        mirrorCardJson,
        mirrorFallbackText,
        true,
      ).catch(err => {
        log('warn', `relay mirror to sub-thread ${updated.ticketId} failed: ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
      });
    }

    return {
      action: 'relay',
      ticket: updated,
      globalChatId: updated.originChatId,
      ...(internalCompletion ? { internalCompletion: true, globalMessageId: '' } : { globalMessageId }),
      ...(mirrorMessageId ? { mirrorMessageId } : {}),
      anchorSubscribed: !internalCompletion && isTicketReusableStatus(updated.status),
      staleTurn,
    };
  }

  async function executeHandbackAsRouter(
    req: SuperAgentCliRequest,
    context: { workerAppId?: string; workerChatId?: string; workerThreadRoot?: string; workerTurnId?: string; workerSessionId?: string },
  ): Promise<Record<string, unknown>> {
    const cfg = getEnabledConfigOrThrow();
    const db = getStore();
    const ts = now();

    const explicitId = req.ticketId ? normalizeTicketId(req.ticketId) : null;
    let ticket = explicitId ? db.getTicket(deps.larkAppId, explicitId) : undefined;
    if (!ticket && context.workerAppId && context.workerChatId && context.workerThreadRoot) {
      const candidate = db.findTicketByWorkerThread(
        context.workerAppId,
        context.workerChatId,
        context.workerThreadRoot,
      );
      if (candidate && candidate.routerAppId === deps.larkAppId) ticket = candidate;
    }
    if (!ticket) {
      throw new SuperAgentError(404, 'ticket_not_found', `未找到工单 ${req.ticketId ?? '(当前子线程)'}`);
    }

    const reason = truncateField(req.reason, SUPERAGENT_LIMITS.maxReasonChars);
    const originalMessage = (req.message ?? '').trim();
    if (!reason) throw new SuperAgentError(400, 'missing_reason', 'handback 必须提供 --reason');
    if (!originalMessage) throw new SuperAgentError(400, 'missing_message', 'handback 必须提供 --message（原始用户消息）');

    // 省略参数时沿用该工单当前原始消息链路，绝不把时间戳当新链路 ID；
    // recordHandback 另有同工单硬顶，伪造不同显式 ID 也不能绕过。
    const sourceMessageId = req.sourceMessageId?.trim()
      || ticket.originMessageId
      || `handback:${ticket.ticketId}`;
    const maxHandbacks = cfg.maxHandbacksPerMessage ?? SUPERAGENT_LIMITS.defaultHandbacksPerMessage;
    const hb = db.recordHandback({
      routerAppId: deps.larkAppId,
      sourceChatId: ticket.originChatId,
      sourceMessageId,
      ticketId: ticket.ticketId,
      reason,
      maxHandbacks,
      now: ts,
    });
    if (!hb.ok) {
      throw new SuperAgentError(
        409,
        'handback_limit_exceeded',
        `消息 ${sourceMessageId} 已退回 ${hb.handbackCount} 次（上限 ${hb.maxHandbacks}），已阻断防止 Router ↔ Worker 死循环，请直接回复用户澄清。`,
      );
    }

    const activeKey = `${deps.larkAppId}:${sourceMessageId}`;
    trackActive(activeInboundMessages, activeKey, 1);
    try {
    if (req.unsubscribe && req.sourceMessageId) {
      db.unsubscribe(deps.larkAppId, ticket.ticketId, 'anchor_msg', ticket.originChatId, req.sourceMessageId, ts);
    }

    const activeTickets = db.listTickets(deps.larkAppId, {
      activeOnly: true,
      limit: cfg.maxInlineTickets ?? SUPERAGENT_LIMITS.defaultInlineTickets,
    });
    const routerPrompt = formatHandbackRouterPrompt({
      ticket,
      reason,
      originalMessage,
      sourceMessageId,
      activeTickets,
    });

    const unified = isUnifiedRouterMode(cfg);
    const handbackTargetChatId = unified
      ? resolveUnifiedHomeChatId(cfg, db.getRouterState(deps.larkAppId), ticket.originChatId)
      : ticket.originChatId;
    if (await isUnsupportedUnifiedHome(cfg, handbackTargetChatId, unified ? 'group' : undefined)) {
      throw new SuperAgentError(409, 'router_home_mode_unsupported', 'Handback 目标 unified Router 主会话为话题群或 new-topic 群，请改用 Owner 私聊或普通群。');
    }

    const delivered = await deps.deliverLocalRouterTurn({
      chatId: handbackTargetChatId,
      turnId: `sa-hb:${sourceMessageId}:${hb.event.handbackCount}`,
      prompt: routerPrompt,
      ownerOpenId: ticket.ownerOpenId,
      sessionTitle: unified ? 'Super-Agent 全局唯一路由' : 'Super-Agent 全局路由',
    });
    if (closed) {
      throw new SuperAgentError(503, 'superagent_service_closed', 'Super-Agent 服务已关闭');
    }
    if (unified) {
      db.upsertRouterState(
        deps.larkAppId,
        { homeChatId: handbackTargetChatId, lastOriginChatId: ticket.originChatId, lastOriginMessageId: sourceMessageId },
        ts,
      );
    }
    const settled = db.settleHandbackIfAdmitted(deps.larkAppId, sourceMessageId, hb.event.updatedAt, now());
    if (!settled) throw new SuperAgentError(409, 'handback_settle_conflict', `Handback ${sourceMessageId} 状态已变化，请重试`);
    const handbackTurnId = req.workerTurnId ?? context.workerTurnId;
    noteExplicitCallback(deps.larkAppId, ticket.ticketId, ts, handbackTurnId);

    return {
      action: 'handback',
      ticketId: ticket.ticketId,
      sourceMessageId,
      handbackCount: hb.event.handbackCount,
      routerSessionId: delivered.sessionId,
    };
    } catch (error) {
      if (!closed) {
        const detail = `handback_delivery_failed: ${error instanceof Error ? error.message : String(error)}`;
        try { db.failRoutingEventIfAdmitted(deps.larkAppId, sourceMessageId, hb.event.updatedAt, detail, now()); }
        catch (rollbackError) { log('warn', `handback rollback ${sourceMessageId} failed: ${String(rollbackError)}`); }
      }
      throw error;
    } finally {
      trackActive(activeInboundMessages, activeKey, -1);
    }
  }

  function resolveBoundTicketForCallback(
    req: SuperAgentCliRequest & { action: 'relay' | 'handback' },
    caller: SuperAgentCliCaller,
  ): SuperAgentTicket {
    const db = getStore();
    const candidates = db.findWorkerBindingCandidates({
      workerAppId: caller.larkAppId,
      workerChatId: caller.chatId,
      workerThreadRoot: caller.rootMessageId,
      workerSessionId: caller.sessionId,
    });
    const active = candidates.filter(ticket => ticket.status !== 'closed');
    if (active.length > 1) {
      throw new SuperAgentError(409, 'worker_binding_ambiguous', `当前 Worker 同时绑定多个活跃工单（${active.map(t => `${t.routerAppId}/${t.ticketId}`).join(', ')}），拒绝回调错投。`);
    }
    const bound = active[0] ?? (req.action === 'relay' ? candidates[0] : undefined);
    if (!bound) {
      throw new SuperAgentError(403, 'worker_binding_required', 'relay/handback 只能由工单绑定的 Worker 话题或精确会话发起。');
    }
    const explicitId = req.ticketId ? normalizeTicketId(req.ticketId) : null;
    if (explicitId && explicitId !== bound.ticketId) {
      throw new SuperAgentError(403, 'ticket_worker_mismatch', `显式工单 ${explicitId} 与当前 Worker 绑定的 ${bound.ticketId} 不一致。`);
    }
    if (req.action === 'handback' && !isTicketActiveStatus(bound.status)) {
      throw new SuperAgentError(409, 'ticket_not_active', `工单 ${bound.ticketId} 已终态，不能 Handback。`);
    }
    return bound;
  }

  function assertExternalGroupOwnerGate(caller: SuperAgentCliCaller, _action: SuperAgentCliRequest['action']): void {
    const cfg = deps.getConfig();
    if (cfg?.enabled !== true) return;
    const workerCandidates = getStore().findWorkerBindingCandidates({
      workerAppId: caller.larkAppId,
      workerChatId: caller.chatId,
      workerThreadRoot: caller.rootMessageId,
      workerSessionId: caller.sessionId,
    });
    if (workerCandidates.length > 0) {
      throw new SuperAgentError(
        403,
        'superagent_worker_cannot_manage',
        '子 Worker 执行面禁止调用 Super-Agent 控制面管理命令，请仅使用 relay / handback 回传给 Router。',
      );
    }
    const actorOpenId = caller.callerOpenId;
    const ok = deps.isOwnerOpenId ? deps.isOwnerOpenId(actorOpenId) : false;
    const inExternalAllChatsGroup = isExternalAllChatsGroup(cfg, caller.chatId, caller.chatType);
    const inOpenDm = caller.chatType === 'p2p' && dmOpenToEveryone();
    if ((inExternalAllChatsGroup || inOpenDm) && !ok) {
      throw new SuperAgentError(
        403,
        'superagent_owner_required',
        '在非白名单外部群或开放私聊中使用 Super-Agent 全局路由能力仅限 Bot Owner 本人。',
      );
    }
    if (!isGlobalRouterSurface(cfg, caller.chatId, caller.chatType, { isOwner: ok, dmOpen: dmOpenToEveryone() })) {
      throw new SuperAgentError(403, 'superagent_router_required', 'Super-Agent 管理与外部会话操作只能在全局 Router 入口面发起。');
    }
  }

  async function handleCli(req: SuperAgentCliRequest, caller: SuperAgentCliCaller): Promise<Record<string, unknown>> {
    if (closed) {
      throw new SuperAgentError(503, 'superagent_service_closed', 'Super-Agent 服务已关闭');
    }
    if (req.action !== 'guide' && req.action !== 'relay' && req.action !== 'handback') {
      assertExternalGroupOwnerGate(caller, req.action);
    }
    switch (req.action) {
      case 'guide':
        return { action: 'guide', guide: SUPERAGENT_GUIDE_TEXT };

      case 'status': {
        const cfg = deps.getConfig();
        if (cfg?.enabled !== true) {
          return { action: 'status', enabled: false };
        }
        const db = getStore();
        const active = db.listTickets(deps.larkAppId, { activeOnly: true, limit: 200 });
        const all = db.listTickets(deps.larkAppId, { activeOnly: false, limit: 200 });
        const recentEvents = db.listRecentRoutingEvents(deps.larkAppId, { limit: 10 });
        return {
          action: 'status',
          enabled: true,
          config: cfg,
          activeTicketCount: active.length,
          totalTicketCount: all.length,
          recentEvents,
        };
      }

      case 'sessions': {
        getEnabledConfigOrThrow();
        if (!deps.isOwnerOpenId || !deps.isOwnerOpenId(caller.callerOpenId)) {
          throw new SuperAgentError(403, 'superagent_owner_required', '查询跨 Bot 活跃会话列表仅限 Bot Owner 本人。');
        }
        if (!deps.listPeerSessions) {
          return { action: 'sessions', sessions: [] };
        }
        if (req.workerAppId && !isValidAppId(req.workerAppId)) {
          throw new SuperAgentError(400, 'invalid_worker_app', 'workerAppId 非法');
        }
        const db = getStore();
        const cfg = deps.getConfig();
        const routerState = db.getRouterState(deps.larkAppId);
        const homeChatId = cfg?.routerHomeChatId ?? routerState?.homeChatId;
        const allTickets = db.listTickets(deps.larkAppId, { activeOnly: false, limit: 200 });
        const ticketBySession = new Map<string, SuperAgentTicket>();
        const ticketByThread = new Map<string, SuperAgentTicket>();
        for (const t of allTickets) {
          if (t.status === 'closed') continue;
          if (t.workerSessionId && !ticketBySession.has(t.workerSessionId)) {
            ticketBySession.set(t.workerSessionId, t);
          }
          if (t.workerChatId && t.workerThreadRoot) {
            const key = `${t.workerChatId}:${t.workerThreadRoot}`;
            if (!ticketByThread.has(key)) ticketByThread.set(key, t);
          }
        }
        const rawSessions = await deps.listPeerSessions({
          botAppId: req.workerAppId?.trim() || undefined,
          includeClosed: req.all === true,
        });
        const q = (req.query ?? '').trim().toLowerCase();
        const filtered = rawSessions
          .filter(s => {
            if (!s.sessionId || !s.chatId) return false;
            // 过滤 Router 自身会话，防止自我认领
            if (s.sessionId === caller.sessionId) return false;
            if (s.larkAppId === deps.larkAppId && homeChatId && s.chatId === homeChatId && !s.rootMessageId) return false;
            if (req.workerAppId && s.larkAppId !== req.workerAppId.trim()) return false;
            // /api/sessions 行的 status 是运行时态（working/idle/starting/dormant…），
            // 不会是字面 'active'；终态只有 'closed'。默认列出所有可恢复的非关闭会话，
            // --all 才额外包含 closed。
            if (!req.all && s.status === 'closed') return false;
            return true;
          })
          .map(s => {
            const bound = ticketBySession.get(s.sessionId)
              ?? (s.rootMessageId ? ticketByThread.get(`${s.chatId}:${s.rootMessageId}`) : undefined);
            return bound ? { ...s, boundTicketId: bound.ticketId } : s;
          })
          .filter(s => {
            if (!q) return true;
            const hay = [
              s.title,
              s.chatName,
              s.botName,
              s.workingDir,
              s.sessionId,
              s.chatId,
              s.larkAppId,
              s.boundTicketId,
            ]
              .filter(Boolean)
              .join(' ')
              .toLowerCase();
            return hay.includes(q);
          })
          .sort((a, b) => {
            const aActive = a.status === 'active' ? 1 : 0;
            const bActive = b.status === 'active' ? 1 : 0;
            if (aActive !== bActive) return bActive - aActive;
            return (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0);
          })
          .slice(0, req.limit ?? 20);
        return { action: 'sessions', sessions: filtered };
      }

      case 'list': {
        getEnabledConfigOrThrow();
        const tickets = getStore().listTickets(deps.larkAppId, {
          activeOnly: !req.all,
          limit: req.limit ?? 30,
        });
        return { action: 'list', tickets };
      }

      case 'show': {
        getEnabledConfigOrThrow();
        const ticketId = normalizeTicketId(req.ticketId);
        if (!ticketId) throw new SuperAgentError(400, 'invalid_ticket_id', '请提供合法的工单号（如 T-1）');
        const db = getStore();
        const ticket = db.getTicket(deps.larkAppId, ticketId);
        if (!ticket) throw new SuperAgentError(404, 'ticket_not_found', `未找到工单 ${ticketId}`);
        const subscriptions = db.listSubscriptionsForTicket(deps.larkAppId, ticketId);
        const events = db.listRecentRoutingEvents(deps.larkAppId, { ticketId, limit: 20 });
        return { action: 'show', ticket, subscriptions, events };
      }

      case 'close': {
        getEnabledConfigOrThrow();
        const ticketId = normalizeTicketId(req.ticketId);
        if (!ticketId) throw new SuperAgentError(400, 'invalid_ticket_id', '请提供合法的工单号（如 T-1）');
        const ts = now();
        const targetStatus = req.status === 'done' ? 'done' : 'closed';
        const updated = getStore().updateTicket(deps.larkAppId, ticketId, {
          status: targetStatus,
          ...(req.summary ? { summary: req.summary } : {}),
          now: ts,
        });
        if (!updated) throw new SuperAgentError(404, 'ticket_not_found', `未找到工单 ${ticketId}`);
        if (targetStatus === 'closed') {
          getStore().failPendingExternalTurnsForTicket(deps.larkAppId, ticketId, 'ticket_closed', ts);
        }
        return { action: 'close', ticket: updated };
      }

      case 'subscribe': {
        getEnabledConfigOrThrow();
        const ticketId = normalizeTicketId(req.ticketId);
        if (!ticketId) throw new SuperAgentError(400, 'invalid_ticket_id', '请提供合法的 --ticket <T-N>');
        if (!isSuperAgentSubscriptionKind(req.kind)) {
          throw new SuperAgentError(400, 'invalid_kind', 'kind 必须是 thread | anchor_msg | external');
        }
        const chatId = (req.chatId ?? caller.chatId).trim();
        const refId = (req.refId ?? '').trim();
        if (!chatId || !refId) throw new SuperAgentError(400, 'missing_ref', 'subscribe 必须提供 --chat 与 --ref');
        let sub: SuperAgentSubscription;
        try {
          sub = getStore().subscribe(deps.larkAppId, ticketId, req.kind, chatId, refId, now());
        } catch (err) {
          throw new SuperAgentError(404, 'ticket_not_found', err instanceof Error ? err.message : String(err));
        }
        return { action: 'subscribe', subscription: sub };
      }

      case 'unsubscribe': {
        getEnabledConfigOrThrow();
        const ticketId = normalizeTicketId(req.ticketId);
        if (!ticketId) throw new SuperAgentError(400, 'invalid_ticket_id', '请提供合法的 --ticket <T-N>');
        if (!isSuperAgentSubscriptionKind(req.kind)) {
          throw new SuperAgentError(400, 'invalid_kind', 'kind 必须是 thread | anchor_msg | external');
        }
        const chatId = (req.chatId ?? caller.chatId).trim();
        const refId = (req.refId ?? '').trim();
        if (!chatId || !refId) throw new SuperAgentError(400, 'missing_ref', 'unsubscribe 必须提供 --chat 与 --ref');
        const removed = getStore().unsubscribe(deps.larkAppId, ticketId, req.kind, chatId, refId, now());
        return { action: 'unsubscribe', removed };
      }

      case 'external-reply': {
        getEnabledConfigOrThrow();
        const requestId = req.externalRequestId?.trim();
        if (!requestId) throw new SuperAgentError(400, 'missing_request_id', 'external-reply 必须提供 --request <requestId>');
        const replyText = (req.message ?? req.summary ?? '').trim();
        if (!replyText) throw new SuperAgentError(400, 'missing_message', 'external-reply 必须提供回复正文');
        const settled = getStore().settleExternalTurn(deps.larkAppId, requestId, 'completed', { replyText, now: now() });
        if (!settled) throw new SuperAgentError(404, 'external_turn_not_found', `未找到外部请求 ${requestId}`);
        return { action: 'external-reply', turn: settled };
      }

      case 'route':
        return executeRouteAction(req, caller);

      case 'relay':
      case 'handback': {
        // 先解析当前 Worker 的精确绑定，再决定本地执行或跨 daemon 回调；
        // 同号 T-N 仅在 routerAppId 内唯一，绝不能让本地同号工单遮蔽远程归属。
        const bound = resolveBoundTicketForCallback(req as SuperAgentCliRequest & { action: 'relay' | 'handback' }, caller);
        const context = {
          workerAppId: caller.larkAppId,
          workerChatId: caller.chatId,
          workerThreadRoot: caller.rootMessageId,
          workerTurnId: caller.turnId,
          workerSessionId: caller.sessionId,
        };
        if (bound.routerAppId === deps.larkAppId) {
          return req.action === 'relay'
            ? executeRelayAsRouter({ ...req, ticketId: bound.ticketId }, context)
            : executeHandbackAsRouter({ ...req, ticketId: bound.ticketId }, context);
        }
        if (!deps.forwardRouterCallback) {
          throw new SuperAgentError(503, 'router_callback_unavailable', `未配置跨 Bot 回调通道，无法回传给 Router ${bound.routerAppId}`);
        }
        const forwarded = await deps.forwardRouterCallback(bound.routerAppId, {
          kind: req.action,
          routerAppId: bound.routerAppId,
          workerAppId: caller.larkAppId,
          workerChatId: caller.chatId,
          workerThreadRoot: caller.rootMessageId,
          workerSessionId: caller.sessionId,
          request: { ...req, ticketId: bound.ticketId, ...(caller.turnId ? { workerTurnId: caller.turnId } : {}) },
        });
        if (!forwarded.ok) {
          throw new SuperAgentError(
            forwarded.status || 502,
            String(forwarded.body.error ?? 'router_callback_failed'),
            String(forwarded.body.message ?? forwarded.body.error ?? '跨 Bot 回调 Router 失败'),
          );
        }
        const forwardedTurnId = req.workerTurnId ?? caller.turnId;
        if (forwarded.body.staleTurn !== true || Boolean(forwardedTurnId)) {
          noteExplicitCallback(bound.routerAppId, bound.ticketId, now(), forwardedTurnId);
        }
        return forwarded.body;
      }

      default:
        throw new SuperAgentError(400, 'unknown_action', `不支持的操作：${String((req as { action?: unknown }).action)}`);
    }
  }

  async function handleWorkerDeliver(payload: SuperAgentWorkerDeliverPayload): Promise<{ sessionId: string; created: boolean }> {
    if (closed) {
      throw new SuperAgentError(503, 'superagent_service_closed', 'Super-Agent 服务已关闭');
    }
    if (!payload || !isValidAppId(payload.routerAppId)) {
      throw new SuperAgentError(400, 'invalid_router_app', 'routerAppId 非法');
    }
    if (!isValidChatId(payload.workerChatId)) {
      throw new SuperAgentError(400, 'invalid_worker_chat', 'workerChatId 非法');
    }
    if (payload.workerThreadRoot !== undefined && !isValidMessageId(payload.workerThreadRoot)) {
      throw new SuperAgentError(400, 'invalid_worker_thread_root', 'workerThreadRoot 非法');
    }
    const ticketId = typeof payload.ticketId === 'string' ? payload.ticketId.trim() : '';
    if (!ticketId) {
      throw new SuperAgentError(400, 'invalid_ticket_id', 'ticketId 不能为空');
    }
    const turnId = typeof payload.turnId === 'string' ? payload.turnId.trim() : '';
    if (!turnId) {
      throw new SuperAgentError(400, 'invalid_turn_id', 'turnId 不能为空');
    }
    const prompt = typeof payload.prompt === 'string' ? payload.prompt : '';
    if (!prompt.trim()) {
      throw new SuperAgentError(400, 'missing_prompt', 'prompt 不能为空');
    }
    const routerAppId = payload.routerAppId.trim();
    const workerChatId = payload.workerChatId.trim();
    const workerThreadRoot = payload.workerThreadRoot?.trim();
    const ownerOpenId = routerAppId === deps.larkAppId ? payload.ownerOpenId : undefined;
    return deps.deliverLocalWorkerTurn({
      chatId: workerChatId,
      ...(workerThreadRoot ? { threadRootId: workerThreadRoot } : {}),
      turnId,
      prompt,
      ...(ownerOpenId !== undefined ? { ownerOpenId } : {}),
      sessionTitle: `${ticketId} · ${payload.ticketTitle ?? ''}`,
      workingDir: payload.workingDir,
      ...(payload.workerSessionId ? { resumeSessionId: payload.workerSessionId } : {}),
      ticketId,
      ...(payload.ownerReadDelegation ? { ownerReadDelegation: payload.ownerReadDelegation } : {}),
    });
  }

  async function handleRouterCallback(payload: SuperAgentRouterCallbackPayload): Promise<Record<string, unknown>> {
    if (closed) {
      throw new SuperAgentError(503, 'superagent_service_closed', 'Super-Agent 服务已关闭');
    }
    if (payload.routerAppId !== deps.larkAppId) {
      throw new SuperAgentError(403, 'router_app_mismatch', '回调目标 Router App ID 不匹配');
    }
    const db = getStore();
    const candidates = db.findWorkerBindingCandidates({
      workerAppId: payload.workerAppId,
      workerChatId: payload.workerChatId,
      workerThreadRoot: payload.workerThreadRoot,
      workerSessionId: payload.workerSessionId,
    });
    const active = candidates.filter(ticket => ticket.status !== 'closed');
    if (active.length > 1) {
      throw new SuperAgentError(409, 'worker_binding_ambiguous', `跨 Bot Worker 同时绑定多个活跃工单（${active.map(t => `${t.routerAppId}/${t.ticketId}`).join(', ')}），拒绝回调错投。`);
    }
    const bound = active[0] ?? (payload.kind === 'relay' ? candidates[0] : undefined);
    if (!bound || bound.routerAppId !== deps.larkAppId) {
      throw new SuperAgentError(403, 'worker_binding_required', '跨 Bot 回调未匹配当前 Router 的 Worker 绑定。');
    }
    const explicitId = payload.request.ticketId ? normalizeTicketId(payload.request.ticketId) : null;
    if (explicitId && explicitId !== bound.ticketId) {
      throw new SuperAgentError(403, 'ticket_worker_mismatch', `回调工单 ${explicitId} 与 Worker 绑定的 ${bound.ticketId} 不一致。`);
    }
    if (payload.kind === 'handback' && !isTicketActiveStatus(bound.status)) {
      throw new SuperAgentError(409, 'ticket_not_active', `工单 ${bound.ticketId} 已终态，不能 Handback。`);
    }
    const ctx = {
      workerAppId: payload.workerAppId,
      workerChatId: payload.workerChatId,
      workerThreadRoot: payload.workerThreadRoot,
      workerSessionId: payload.workerSessionId,
    };
    const request = { ...payload.request, action: payload.kind, ticketId: bound.ticketId } as SuperAgentCliRequest;
    return payload.kind === 'relay'
      ? executeRelayAsRouter(request, ctx)
      : executeHandbackAsRouter(request, ctx);
  }

  async function onWorkerTurnSettled(input: SuperAgentWorkerTurnSettledInput): Promise<SuperAgentAutoRelayResult> {
    if (closed) {
      return { relayed: false, reason: 'service_closed' };
    }
    if (!input.turnId || !input.sessionId) {
      return { relayed: false, reason: 'missing_turn_identity' };
    }
    if (input.outcome !== 'delivered' && !input.blocked) {
      return { relayed: false, reason: 'outcome_not_relayable' };
    }
    const rawFinalText = input.finalText ?? '';
    const cleanFinalText = rawFinalText.trim();
    if (!cleanFinalText || cleanFinalText === 'BOTMUX_NOTHING_TO_SEND') {
      return { relayed: false, reason: 'empty_final_text' };
    }
    if (!store && !existsSync(superAgentDbPath(deps.dataDir))) {
      return { relayed: false, reason: 'no_db' };
    }

    const db = getStore();
    const candidates = db.findWorkerBindingCandidates({
      workerAppId: deps.larkAppId,
      workerChatId: input.chatId,
      workerThreadRoot: input.rootMessageId,
      workerSessionId: input.sessionId,
    });
    const activeCandidates = candidates.filter(candidate => isTicketActiveStatus(candidate.status));
    if (activeCandidates.length > 1) {
      log(
        'warn',
        `auto-relay skipped due to ambiguous active worker bindings: ${activeCandidates.map(t => `${t.routerAppId}/${t.ticketId}`).join(', ')}`,
      );
      return { relayed: false, reason: 'worker_binding_ambiguous' };
    }
    const ticket = activeCandidates[0];
    if (!ticket) {
      return { relayed: false, reason: 'no_active_ticket' };
    }

    const turnKey = `${input.sessionId}:${input.turnId}`;
    if (autoRelayedTurns.has(turnKey) || autoRelayInFlight.has(turnKey)) {
      return { relayed: false, reason: 'already_auto_relayed', ticketId: ticket.ticketId };
    }

    const exactCallbackKey = `${ticket.routerAppId}:${ticket.ticketId}:${input.turnId}`;
    if (explicitCallbackTurns.has(exactCallbackKey)) {
      return { relayed: false, reason: 'explicit_callback_recorded', ticketId: ticket.ticketId };
    }
    const existingReceipt = db.getRelayReceipt(ticket.routerAppId, input.sessionId, input.turnId);
    if (!existingReceipt) {
      const legacyCallbackKey = `${ticket.routerAppId}:${ticket.ticketId}`;
      const lastLegacyExplicitAt = explicitLegacyCallbackAt.get(legacyCallbackKey);
      const windowStart = (input.startedAt ?? ((input.settledAt ?? now()) - 60_000)) - 5_000;
      if (lastLegacyExplicitAt !== undefined && lastLegacyExplicitAt >= windowStart) {
        return { relayed: false, reason: 'explicit_callback_recorded', ticketId: ticket.ticketId };
      }
    }

    autoRelayInFlight.add(turnKey);
    const content = truncateMarkdown(rawFinalText, SUPERAGENT_LIMITS.maxRelayContentChars);
    const relayReq: SuperAgentCliRequest = {
      action: 'relay',
      ticketId: ticket.ticketId,
      status: input.blocked ? 'blocked' : 'in_progress',
      message: content,
      autoRelay: true,
      workerTurnId: input.turnId,
    };

    try {
      if (ticket.routerAppId === deps.larkAppId) {
        await executeRelayAsRouter(relayReq, {
          workerAppId: deps.larkAppId,
          workerChatId: input.chatId,
          workerThreadRoot: input.rootMessageId ?? ticket.workerThreadRoot,
          workerTurnId: input.turnId,
          workerSessionId: input.sessionId,
        });
      } else {
        if (!deps.forwardRouterCallback) {
          return { relayed: false, reason: 'router_callback_unavailable', ticketId: ticket.ticketId };
        }
        const forwarded = await deps.forwardRouterCallback(ticket.routerAppId, {
          kind: 'relay',
          routerAppId: ticket.routerAppId,
          workerAppId: deps.larkAppId,
          workerChatId: input.chatId,
          workerThreadRoot: input.rootMessageId ?? ticket.workerThreadRoot,
          workerSessionId: input.sessionId,
          request: relayReq,
        });
        if (!forwarded.ok) {
          log('warn', `auto-relay for ${ticket.ticketId} failed: ${String(forwarded.body.message ?? forwarded.body.error ?? forwarded.status)}`);
          return { relayed: false, reason: 'router_callback_failed', ticketId: ticket.ticketId };
        }
      }
      rememberAutoRelayedTurn(turnKey);
      log('info', `auto-relayed worker turn ${input.turnId.slice(0, 8)} for ${ticket.ticketId} -> ${ticket.originChatId}`);
      return { relayed: true, reason: 'auto_relayed', ticketId: ticket.ticketId };
    } catch (err) {
      log('warn', `auto-relay for ${ticket.ticketId} failed: ${err instanceof Error ? err.message : String(err)}`);
      return { relayed: false, reason: 'relay_error', ticketId: ticket.ticketId };
    } finally {
      autoRelayInFlight.delete(turnKey);
    }
  }

  async function dispatchExternalInbound(
    payload: SuperAgentExternalInboundPayload,
    requestId: string,
    claimed?: SuperAgentExternalTurn,
  ): Promise<SuperAgentExternalInboundResult> {
    const cfg = getEnabledConfigOrThrow();
    const externalChatId = payload.externalChatId?.trim();
    const externalThreadId = payload.externalThreadId?.trim();
    const text = (payload.text ?? '').trim();
    if (!externalChatId || !externalThreadId) {
      throw new SuperAgentError(400, 'invalid_external_target', '必须提供 externalChatId 与 externalThreadId');
    }
    if (!text && !payload.attachmentsBlock?.trim()) {
      throw new SuperAgentError(400, 'missing_text', '外部入站消息正文不能为空');
    }

    const db = getStore();
    const ts = now();
    const persistedPayload = JSON.stringify({ ...payload, requestId });
    const claimRoute = (route: { ticketId?: string; path: SuperAgentRoutingEvent['path']; workerTurnId?: string }) => {
      if (claimed) {
        return {
          created: true,
          turn: db.prepareExternalTurnDispatch(deps.larkAppId, requestId, route, ts) ?? claimed,
        };
      }
      return db.createExternalTurn({
        requestId,
        routerAppId: deps.larkAppId,
        externalChatId: externalChatId!,
        externalThreadId: externalThreadId!,
        externalMessageId: payload.externalMessageId,
        ticketId: route.ticketId,
        path: route.path,
        workerTurnId: route.workerTurnId,
        requestPayload: persistedPayload,
        now: ts,
      });
    };

    // Fast Path：优先按显式 #T-N 标签或已有 `external` 订阅直接命中子工单（零 Router LLM 成本）
    // 含刚完成（done）的同话题工单：自动重开并复用原 Worker 管道；仅人工显式 closed 彻底断开。
    const canReuseExternalTicket = (t: SuperAgentTicket): boolean =>
      (isTicketActiveStatus(t.status) || t.status === 'done') && isTicketBoundToWorker(t);
    const tagged = parseExplicitTicketTag(text);
    let matchedTicket: SuperAgentTicket | undefined;
    let strippedText = text;
    if (tagged) {
      const candidate = db.getTicket(deps.larkAppId, tagged.ticketId);
      if (candidate && canReuseExternalTicket(candidate)) {
        matchedTicket = candidate;
        strippedText = tagged.strippedText || text;
      }
    }
    if (!matchedTicket) {
      const subscribed = db
        .findTicketsBySubscription(deps.larkAppId, 'external', externalChatId, externalThreadId, { includeClosed: true })
        .filter(canReuseExternalTicket);
      matchedTicket = subscribed[0];
    }

    if (matchedTicket) {
      const claimedRoute = claimRoute({
        ticketId: matchedTicket.ticketId,
        path: tagged ? 'passthrough_tag' : 'passthrough_thread',
        workerTurnId: `sa-ext:${requestId}`,
      });
      if (!claimedRoute.created) return externalResult(claimedRoute.turn);
      const turn = claimedRoute.turn;
      const workerAppId = matchedTicket.workerAppId ?? deps.larkAppId;
      if (turn.workerGeneration === undefined) {
        throw new SuperAgentError(409, 'worker_turn_claim_failed', `工单 ${matchedTicket.ticketId} 无法分配持久 Worker 回合代际`);
      }
      const prompt = formatPassthroughWorkerPrompt({
        ticket: matchedTicket,
        reason: tagged ? 'explicit_tag' : 'subscribed_thread',
        senderName: payload.senderName,
        senderOpenId: payload.senderId,
        sourceChatId: externalChatId,
        sourceMessageId: payload.externalMessageId ?? requestId,
        text: strippedText,
        attachmentsBlock: payload.attachmentsBlock,
      });
      try {
        const res = await deliverToTargetWorker({
          ticket: matchedTicket,
          workerAppId,
          workerChatId: matchedTicket.workerChatId!,
          workerThreadRoot: matchedTicket.workerThreadRoot,
          workerSessionId: matchedTicket.workerSessionId,
          turnId: `sa-ext:${requestId}`,
          prompt,
          ownerOpenId: workerAppId === deps.larkAppId ? matchedTicket.ownerOpenId : undefined,
        });
        if (closed) {
          throw new SuperAgentError(503, 'superagent_service_closed', 'Super-Agent 服务已关闭');
        }
        const routedAt = now();
        const routed = db.markRoutedIfActive(deps.larkAppId, matchedTicket.ticketId, {
          ...(res.sessionId ? { workerSessionId: res.sessionId } : {}),
          sourceMessageId: `external:${requestId}`,
          workerTurnId: `sa-ext:${requestId}`,
          workerGeneration: turn.workerGeneration,
          allowDoneReopen: true,
          now: routedAt,
        });
        const latestTicket = db.getTicket(deps.larkAppId, matchedTicket.ticketId);
        if (!routed && (!latestTicket || latestTicket.status === 'closed')) {
          db.settleExternalTurn(deps.larkAppId, requestId, 'failed', {
            error: 'ticket_closed',
            ticketId: matchedTicket.ticketId,
            now: routedAt,
          });
          throw new SuperAgentError(409, 'ticket_not_active', `工单 ${matchedTicket.ticketId} 在投递期间已关闭`);
        }
        db.markExternalTurnAccepted(deps.larkAppId, requestId, routedAt);
        const deliveredTicket = routed ?? latestTicket!;
        db.subscribe(deps.larkAppId, matchedTicket.ticketId, 'external', externalChatId, externalThreadId, ts);
        await mirrorToWorkerSubThread(deliveredTicket, {
          label: '外部渠道直通',
          body: strippedText,
          senderName: payload.senderName,
        });
        if (closed) {
          throw new SuperAgentError(503, 'superagent_service_closed', 'Super-Agent 服务已关闭');
        }
        return externalResult(db.getExternalTurn(deps.larkAppId, requestId) ?? turn);
      } catch (err) {
        if (err instanceof SuperAgentError && err.code === 'superagent_service_closed') {
          throw err;
        }
        const errMsg = err instanceof Error ? err.message : String(err);
        if (!closed) {
          const failed = db.failExternalTurnIfDispatching(deps.larkAppId, requestId, turn.updatedAt, errMsg, now())
            ?? db.getExternalTurn(deps.larkAppId, requestId)
            ?? turn;
          throw new SuperAgentError(502, 'external_passthrough_failed', `外部渠道直通失败：${failed.error ?? errMsg}`);
        }
        throw new SuperAgentError(502, 'external_passthrough_failed', `外部渠道直通失败：${errMsg}`);
      }
    }

    // Slow Path：汇聚进统一全局 Router 会话（需确定一个合法的 Router 主会话 chatId）
    if (!isUnifiedRouterMode(cfg)) {
      throw new SuperAgentError(409, 'external_per_chat_unsupported', '外部渠道慢路径目前仅支持 unified Router；请改用 unified 或为外部话题显式绑定工单。');
    }
    const routerState = db.getRouterState(deps.larkAppId);
    const homeChatId =
      cfg.routerHomeChatId
      ?? routerState?.homeChatId
      ?? cfg.globalChatIds?.[0]
      ?? cfg.defaultWorkerChatId;
    if (!homeChatId) {
      throw new SuperAgentError(
        409,
        'router_home_chat_missing',
        '请先在 Super-Agent 配置中指定「统一 Router 主会话」或「兜底子任务群」，或在飞书里与 Router Bot 对话一次建立主会话。',
      );
    }
    if (cfg.excludedChatIds?.includes(homeChatId)) {
      throw new SuperAgentError(409, 'router_home_excluded', '统一 Router 主会话已被 excludedChatIds 排除，请先修正配置。');
    }
    if (await isUnsupportedUnifiedHome(cfg, homeChatId, 'group')) {
      throw new SuperAgentError(409, 'router_home_mode_unsupported', '统一 Router 主会话不支持话题群或 new-topic 群，请改用 Owner 私聊或普通群。');
    }
    const routerOwnerOpenId = deps.getRouterOwnerOpenId?.();
    const ownerGateRequired = isExternalAllChatsGroup(cfg, homeChatId, 'group') || dmOpenToEveryone();
    if (ownerGateRequired && (payload.isOwner !== true || !routerOwnerOpenId)) {
      throw new SuperAgentError(409, 'router_owner_identity_missing', '当前 Router 主会话要求 Owner 身份；外部请求必须经 host-admin 显式标记 isOwner，且本 Bot 已配置 Owner。');
    }

    const claimedRoute = claimRoute({ path: 'router_eval', workerTurnId: `sa-ext-router:${requestId}` });
    if (!claimedRoute.created) return externalResult(claimedRoute.turn);
    const turn = claimedRoute.turn;
    const prompt = formatExternalInboundRouterPrompt({
      requestId,
      externalChatId,
      externalThreadId,
      externalMessageId: payload.externalMessageId,
      senderName: payload.senderName,
      senderId: payload.senderId,
      text,
      attachmentsBlock: payload.attachmentsBlock,
    });
    try {
      await deps.deliverLocalRouterTurn({
        chatId: homeChatId,
        turnId: `sa-ext-router:${requestId}`,
        prompt,
        ...(payload.isOwner === true && routerOwnerOpenId ? { ownerOpenId: routerOwnerOpenId } : {}),
        sessionTitle: 'Super-Agent 全局唯一路由',
      });
      if (closed) {
        throw new SuperAgentError(503, 'superagent_service_closed', 'Super-Agent 服务已关闭');
      }
      db.markExternalTurnAccepted(deps.larkAppId, requestId, now());
      return externalResult(db.getExternalTurn(deps.larkAppId, requestId) ?? turn);
    } catch (err) {
      if (err instanceof SuperAgentError && err.code === 'superagent_service_closed') {
        throw err;
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      if (!closed) {
        const failed = db.failExternalTurnIfDispatching(deps.larkAppId, requestId, turn.updatedAt, errMsg, now())
          ?? db.getExternalTurn(deps.larkAppId, requestId);
        throw new SuperAgentError(502, 'external_router_deliver_failed', `外部渠道汇聚至全局 Router 失败：${failed?.error ?? errMsg}`);
      }
      throw new SuperAgentError(502, 'external_router_deliver_failed', `外部渠道汇聚至全局 Router 失败：${errMsg}`);
    }
  }

  async function handleExternalInbound(payload: SuperAgentExternalInboundPayload): Promise<SuperAgentExternalInboundResult> {
    if (closed) {
      throw new SuperAgentError(503, 'superagent_service_closed', 'Super-Agent 服务已关闭');
    }
    getEnabledConfigOrThrow();
    const requestId = payload.requestId?.trim() || `sa_ext_${randomUUID()}`;
    trackActive(activeExternalRequests, requestId, 1);
    startRecovery();
    try {
      const db = getStore();
      const existing = db.getExternalTurn(deps.larkAppId, requestId);
      if (existing?.status === 'completed') return externalResult(existing);
      if (existing?.status === 'failed' && existing.error === 'ticket_closed') return externalResult(existing);
      if (existing?.status === 'pending' && existing.deliveryState === 'accepted') {
        // accepted 超期只先把超时结果暴露给本轮轮询；下一次显式重投才接管，避免
        // 调用方把 POST 当轮询时在长任务边界反复重投同一请求。
        db.expireStaleExternalTurns(now(), deps.larkAppId);
        return externalResult(db.getExternalTurn(deps.larkAppId, requestId) ?? existing);
      }
      if (existing?.status === 'pending') {
        db.expireStaleExternalTurns(now(), deps.larkAppId);
        const current = db.getExternalTurn(deps.larkAppId, requestId) ?? existing;
        if (current.status === 'pending'
          && now() - current.updatedAt < SUPERAGENT_LIMITS.externalDispatchTimeoutMs) {
          return externalResult(current);
        }
      }

      const beforeRetry = db.getExternalTurn(deps.larkAppId, requestId);
      if (beforeRetry) {
        const claim = db.claimExternalTurnRetry(deps.larkAppId, requestId, { now: now() });
        if (!claim.claimed) return externalResult(claim.turn);
        let replay: SuperAgentExternalInboundPayload = { ...payload, requestId };
        const raw = db.getExternalTurnRequestPayload(deps.larkAppId, requestId);
        if (raw) {
          try {
            const persisted = JSON.parse(raw) as SuperAgentExternalInboundPayload;
            if (persisted.externalChatId === beforeRetry.externalChatId
              && persisted.externalThreadId === beforeRetry.externalThreadId) {
              replay = { ...persisted, requestId };
            }
          } catch { /* 损坏恢复载荷时退回本次显式重投正文 */ }
        }
        return dispatchExternalInbound(replay, requestId, claim.turn);
      }
      return dispatchExternalInbound({ ...payload, requestId }, requestId);
    } finally {
      trackActive(activeExternalRequests, requestId, -1);
    }
  }

  async function recoverStale(opts: { startup?: boolean } = {}): Promise<void> {
    if (closed || recoveryRunning || deps.getConfig()?.enabled !== true) return;
    recoveryRunning = true;
    try {
      const db = getStore();
      const ts = now();
      db.expireStaleExternalTurns(ts, deps.larkAppId);
      const routingRecoveries = db.listStaleRoutingRecoveries(deps.larkAppId, {
        updatedBefore: ts - SUPERAGENT_LIMITS.routingEventLeaseMs,
        includeAllAdmitted: opts.startup === true,
        limit: 50,
      });
      for (const recovery of routingRecoveries) {
        if (closed) break;
        const event = recovery.event;
        if (activeInboundMessages.has(`${event.routerAppId}:${event.sourceMessageId}`)) continue;
        const replay = recovery.recoveryPayload ? parseInboundRecovery(recovery.recoveryPayload) : undefined;
        const failed = db.failRoutingEventIfAdmitted(
          event.routerAppId,
          event.sourceMessageId,
          event.updatedAt,
          opts.startup === true ? 'daemon_restart_before_delivery_settled' : 'routing_event_lease_expired',
          now(),
        );
        if (!failed || !replay) continue;
        try {
          await tryHandleInbound({ ...replay, now: now() });
        } catch (error) {
          log('warn', `startup replay ${event.sourceMessageId} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (closed) break;
      }
      if (closed) return;

      const externalRecoveries = db.listStaleExternalRecoveries(deps.larkAppId, {
        includeAllDispatching: opts.startup === true,
        now: now(),
        limit: 50,
      });
      for (const recovery of externalRecoveries) {
        if (closed) break;
        const requestId = recovery.turn.requestId;
        if (activeExternalRequests.has(requestId)) continue;
        if (!recovery.requestPayload) {
          db.failExternalTurnIfDispatching(deps.larkAppId, requestId, recovery.turn.updatedAt, 'external_recovery_payload_missing', now());
          continue;
        }
        let replay: SuperAgentExternalInboundPayload | undefined;
        try {
          const parsed = JSON.parse(recovery.requestPayload) as SuperAgentExternalInboundPayload;
          if (parsed.externalChatId === recovery.turn.externalChatId
            && parsed.externalThreadId === recovery.turn.externalThreadId) {
            replay = { ...parsed, requestId };
          }
        } catch { /* 下方按不可重放处理 */ }
        if (!replay) {
          db.failExternalTurnIfDispatching(deps.larkAppId, requestId, recovery.turn.updatedAt, 'external_recovery_payload_invalid', now());
          continue;
        }
        const claim = db.claimExternalTurnRetry(deps.larkAppId, requestId, {
          now: now(),
          automatic: true,
          includeAllDispatching: opts.startup === true,
          expectedUpdatedAt: recovery.turn.updatedAt,
          expectedDeliveryAttempts: recovery.turn.deliveryAttempts,
        });
        if (!claim.claimed) continue;
        trackActive(activeExternalRequests, requestId, 1);
        try {
          await dispatchExternalInbound(replay, requestId, claim.turn);
        } catch (error) {
          log('warn', `external recovery ${requestId} failed: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
          trackActive(activeExternalRequests, requestId, -1);
        }
        if (closed) break;
      }
      if (closed) return;

      const internalRecoveries = db.listDueInternalCompletions(deps.larkAppId, now(), 20);
      for (const record of internalRecoveries) {
        if (closed) break;
        if (activeInternalCompletions.has(record.turnId)) continue;
        const currentTicket = db.getTicket(deps.larkAppId, record.ticketId);
        if (!currentTicket || currentTicket.status === 'closed') {
          const reason = currentTicket ? 'ticket_closed' : 'ticket_not_found';
          db.markInternalCompletionCancelled(deps.larkAppId, record.turnId, reason, now());
          log('info', `internal completion ${record.ticketId} cancelled before retry: ${reason}`);
          continue;
        }
        let retryPrompt = record.prompt;
        let corrective = record.corrective;
        // pending 期间工单已进入新回合（legacy 无 workerTurnId 同样按当前 activeWorkerTurnId 判定）：
        // 恢复时降级为较早回合留痕，不能按当前结论交付。
        const becameStale = !record.stale && Boolean(currentTicket.activeWorkerTurnId)
          && currentTicket.activeWorkerTurnId !== (record.workerTurnId ?? '');
        if (becameStale) {
          retryPrompt = buildInternalCompletionCorrectionPrompt(record.prompt);
          corrective = true;
          db.markInternalCompletionStale(deps.larkAppId, record.turnId, retryPrompt, now());
        }
        const deliveryTurnId = corrective
          ? internalCompletionCorrectionTurnId(record.turnId)
          : record.turnId;
        activeInternalCompletions.add(record.turnId);
        try {
          try {
            await deps.deliverLocalRouterTurn({
              chatId: record.targetChatId,
              turnId: deliveryTurnId,
              prompt: retryPrompt,
              ...(record.ownerOpenId ? { ownerOpenId: record.ownerOpenId } : {}),
              ...(record.sessionTitle ? { sessionTitle: record.sessionTitle } : {}),
              queueAfterActiveTurn: true,
            });
          } catch (error) {
            if (closed) break;
            const errorText = error instanceof Error ? error.message : String(error);
            const failedAt = now();
            const attempts = record.attempts + 1;
            const final = attempts >= SUPERAGENT_LIMITS.internalCompletionMaxAttempts;
            db.markInternalCompletionRetryFailure(
              deps.larkAppId,
              record.turnId,
              truncateField(errorText, 500),
              failedAt + SUPERAGENT_LIMITS.internalCompletionRetryDelayMs * attempts,
              final,
              failedAt,
            );
            log('warn', `internal completion retry failed for ${record.ticketId} (attempt ${attempts}): ${errorText}`);
            if (final) {
              await notifyInternalSyncFailureOnce(db.getInternalCompletion(deps.larkAppId, record.turnId) ?? record);
            }
            if (closed) break;
            continue;
          }
          if (closed) break;
          const postDeliverTicket = db.getTicket(deps.larkAppId, record.ticketId);
          if (!postDeliverTicket || postDeliverTicket.status === 'closed') {
            const reason = postDeliverTicket ? 'ticket_closed' : 'ticket_not_found';
            db.markInternalCompletionCancelled(deps.larkAppId, record.turnId, reason, now());
            log('info', `internal completion ${record.ticketId} cancelled after retry delivery: ${reason}`);
            continue;
          }
          const doneAt = now();
          db.markInternalCompletionDelivered(deps.larkAppId, record.turnId, doneAt);
          if (record.workerTurnId && record.workerSessionId) {
            try {
              db.recordRelayReceipt({
                routerAppId: deps.larkAppId,
                sessionId: record.workerSessionId,
                turnId: record.workerTurnId,
                ticketId: record.ticketId,
                kind: record.receiptKind ?? 'explicit',
                globalMessageId: `internal-router:${record.turnId}`,
                createdAt: doneAt,
              });
            } catch (error) {
              log('warn', `internal completion receipt record failed for ${record.ticketId}: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
        } finally {
          activeInternalCompletions.delete(record.turnId);
        }
      }
      if (closed) return;

      const noticeRetries = db.listInternalCompletionNoticeRetries(deps.larkAppId, now(), 20);
      for (const record of noticeRetries) {
        if (closed) break;
        await notifyInternalSyncFailureOnce(record);
        if (closed) break;
      }
      if (closed) return;

      const failureNotices = db.listDueFailureNotices(deps.larkAppId, now(), 20);
      for (const notice of failureNotices) {
        if (closed) break;
        await trySendFailureNotice(notice.noticeKey);
        if (closed) break;
      }
    } finally {
      recoveryRunning = false;
    }
  }

  function startRecovery(): void {
    if (recoveryTimer || closed || deps.getConfig()?.enabled !== true) return;
    void recoverStale({ startup: true }).catch(error => {
      log('warn', `startup recovery failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    recoveryTimer = setInterval(() => {
      void recoverStale().catch(error => {
        log('warn', `periodic recovery failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, SUPERAGENT_LIMITS.recoverySweepIntervalMs);
    recoveryTimer.unref?.();
  }

  return {
    tryHandleInbound,
    renderContextBlock,
    handleCli,
    handleWorkerDeliver,
    handleRouterCallback,
    handleExternalInbound,
    onWorkerTurnSettled,
    recoverStale,
    startRecovery,
    close: () => {
      closed = true;
      if (recoveryTimer) clearInterval(recoveryTimer);
      recoveryTimer = undefined;
      store?.close();
      store = null;
    },
  };
}
