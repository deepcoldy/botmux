/**
 * Super-Agent 纯路由判定引擎与上下文渲染器（无 I/O）。
 *
 * 负责将每条入站消息分成两类路径：
 *   1. Fast Path（Pass-Through，0 Router LLM 成本）：
 *      - F1 显式工单标签（`#T-12 ...`）
 *      - F2 引用回复全局回执锚点（`parentId` / `rootId` 命中 `anchor_msg` 订阅）
 *      - F3 已订阅的外部/子线程直通（`rootId` 命中 `thread` 订阅，排除 Worker 自身所在线程避免自回环）
 *      - F4 可选单活跃工单粘性窗口（默认关闭，仅显式配置 `stickySingleActiveWindowMs > 0` 生效）
 *   2. Slow Path（Router Eval）：
 *      - 全局入口面上无确定性命中 → 交给常驻全局 Router 语义裁决，并按 Inline vs Spill 注入最近活跃 Ticket 摘要表。
 */
import {
  SUPERAGENT_LIMITS,
  isExternalAllChatsGroup,
  isFinalOnlyOrigin,
  isGlobalRouterSurface,
  isTicketActiveStatus,
  isTicketBoundToWorker,
  isTicketReusableStatus,
  normalizeCardMarkdown,
  parseExplicitTicketTag,
  type SuperAgentConfig,
  type SuperAgentRoutingEvent,
  type SuperAgentRoutingPath,
  type SuperAgentTicket,
} from './model.js';
import { chatAppLink, threadAppLink, type Brand } from '../../im/lark/lark-hosts.js';
import { TURN_REPLY_CARD_MAX_BYTES, turnReplyCardRequestBytes } from '../../im/lark/turn-reply-card-size.js';

export interface SuperAgentResolvedAttachments {
  count: number;
  /** 与普通回合一致的 `<attachments ...>...</attachments>` XML 清单（含本机绝对路径）。 */
  block: string;
  /** 人类可读的附件摘要（如 `图片、report.pdf`）。 */
  summary?: string;
  /** 仅在 `claimRoutingEvent` 首次认领成功后触发的延迟通知钩子（绝不写入 `recoveryPayload`），
   *  用于避免并发重复收取同一条消息或失败恢复重放时重复向群聊发提示。 */
  onClaimed?: () => Promise<void>;
}

export interface SuperAgentInboundMessage {
  routerAppId: string;
  chatId: string;
  chatType: 'group' | 'p2p';
  /** 当前消息经 event-dispatcher 路由后的作用域；仅 `thread` 时表明已落在子线程自身会话。 */
  routingScope?: 'thread' | 'chat';
  messageId: string;
  rootId?: string;
  parentId?: string;
  text: string;
  senderOpenId?: string;
  senderName?: string;
  /** 发送者是否为本 Bot 的权威 Owner/Admin（`globalScope === 'all_chats'` 外部群安全闸）。 */
  senderIsOwner?: boolean;
  /** 私聊是否对任意人开放（p2pOpen / 无白名单 open）；为 true 时 DM 面叠加 Owner 闸。 */
  dmOpen?: boolean;
  isSlashCommand: boolean;
  /** 已经由 Super-Agent 转发/合成的内部回合标记，防止重入死循环。 */
  isSuperAgentSynthetic?: boolean;
  /** 可选：仅当 Super-Agent 实际接管该入站消息（直通或跨群汇聚）时才触发延迟下载，避免重复下载。 */
  resolveAttachments?: () => Promise<SuperAgentResolvedAttachments | undefined>;
  now?: number;
}

export interface SuperAgentRouteLookup {
  getRoutingEvent(routerAppId: string, sourceMessageId: string): SuperAgentRoutingEvent | undefined;
  getTicket(routerAppId: string, ticketId: string): SuperAgentTicket | undefined;
  findTicketsBySubscription(
    routerAppId: string,
    kind: 'thread' | 'anchor_msg' | 'external',
    chatId: string,
    refId: string,
  ): SuperAgentTicket[];
  listActiveTickets(routerAppId: string, limit: number): SuperAgentTicket[];
}

export type SuperAgentPassthroughReason =
  | 'explicit_tag'
  | 'quote_anchor'
  | 'subscribed_thread'
  | 'sticky_single_active';

export type SuperAgentRouteDecision =
  | { kind: 'disabled' }
  | { kind: 'bypass_command' }
  | { kind: 'bypass_synthetic' }
  | { kind: 'not_surface' }
  | { kind: 'duplicate'; event: SuperAgentRoutingEvent }
  | {
      kind: 'passthrough';
      reason: SuperAgentPassthroughReason;
      path: SuperAgentRoutingPath;
      tickets: SuperAgentTicket[];
      strippedText: string;
    }
  | {
      kind: 'router_eval';
      activeTickets: SuperAgentTicket[];
    };

function isSameWorkerThread(
  ticket: SuperAgentTicket,
  routerAppId: string,
  chatId: string,
  rootId: string | undefined,
  routingScope: 'thread' | 'chat' | undefined,
): boolean {
  // 只有当入站路由本身已落在该子线程的 thread-scope 会话时才跳过直通；
  // 私聊模式下 DM 消息被 event-dispatcher 折叠为 chat-scope（指向全局 Router），
  // 用户点开私聊子回复串发消息时 routingScope === 'chat'，必须继续走直通进入子 Worker！
  if (!rootId || routingScope !== 'thread') return false;
  return (
    (ticket.workerAppId ?? routerAppId) === routerAppId
    && ticket.workerChatId === chatId
    && ticket.workerThreadRoot === rootId
  );
}

function dedupeTicketsById(tickets: readonly SuperAgentTicket[]): SuperAgentTicket[] {
  if (tickets.length <= 1) return [...tickets];
  const seen = new Set<string>();
  const unique: SuperAgentTicket[] = [];
  for (const ticket of tickets) {
    if (seen.has(ticket.ticketId)) continue;
    seen.add(ticket.ticketId);
    unique.push(ticket);
  }
  return unique;
}

function normalizeInlineLimit(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return SUPERAGENT_LIMITS.defaultInlineTickets;
  }
  const floored = Math.floor(raw);
  if (floored < SUPERAGENT_LIMITS.minInlineTickets) return SUPERAGENT_LIMITS.minInlineTickets;
  if (floored > SUPERAGENT_LIMITS.maxInlineTickets) return SUPERAGENT_LIMITS.maxInlineTickets;
  return floored;
}

function normalizeStickyWindowMs(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return 0;
  }
  return Math.min(Math.floor(raw), SUPERAGENT_LIMITS.maxStickyWindowMs);
}

/**
 * 纯函数：决定一条入站消息走哪条 Super-Agent 路径。
 */
export function decideSuperAgentInboundRoute(input: {
  config: SuperAgentConfig | undefined;
  message: SuperAgentInboundMessage;
  lookup: SuperAgentRouteLookup;
}): SuperAgentRouteDecision {
  const { config, message, lookup } = input;
  if (config?.enabled !== true) return { kind: 'disabled' };
  if (message.isSuperAgentSynthetic) return { kind: 'bypass_synthetic' };
  if (message.isSlashCommand) return { kind: 'bypass_command' };

  const existing = lookup.getRoutingEvent(message.routerAppId, message.messageId);
  if (existing && existing.routerAppId === message.routerAppId && existing.status !== 'failed') {
    return { kind: 'duplicate', event: existing };
  }

  const onGlobalSurface = isGlobalRouterSurface(config, message.chatId, message.chatType, {
    isOwner: message.senderIsOwner === true,
    dmOpen: message.dmOpen === true,
  });

  // F1: 显式工单标签 `#T-12 ...`（仅在全局入口面生效；支持 done 自动重开，仅拒收人工 closed；
  // 排除 Worker 自身所在线程避免自回环）
  if (onGlobalSurface) {
    const tagged = parseExplicitTicketTag(message.text);
    if (tagged) {
      const ticket = lookup.getTicket(message.routerAppId, tagged.ticketId);
      if (
        ticket
        && ticket.routerAppId === message.routerAppId
        && isTicketReusableStatus(ticket.status)
        && isTicketBoundToWorker(ticket)
        && !isSameWorkerThread(ticket, message.routerAppId, message.chatId, message.rootId, message.routingScope)
      ) {
        return {
          kind: 'passthrough',
          reason: 'explicit_tag',
          path: 'passthrough_tag',
          tickets: [ticket],
          strippedText: tagged.strippedText,
        };
      }
    }
  }

  // F2: 引用回复全局回执/结论锚点（`parentId` 优先，其次 `rootId`）→ 0 模型成本直通对应子 Thread（含 done 自动重开）
  if (onGlobalSurface) {
    const anchorCandidates = [message.parentId, message.rootId].filter(
      (id): id is string => typeof id === 'string' && id.length > 0,
    );
    const seen = new Set<string>();
    for (const refId of anchorCandidates) {
      if (seen.has(refId)) continue;
      seen.add(refId);
      const matched = dedupeTicketsById(
        lookup
          .findTicketsBySubscription(message.routerAppId, 'anchor_msg', message.chatId, refId)
          .filter(
            t => t.routerAppId === message.routerAppId
              && isTicketReusableStatus(t.status)
              && isTicketBoundToWorker(t)
              && !isSameWorkerThread(t, message.routerAppId, message.chatId, message.rootId, message.routingScope),
          ),
      );
      if (matched.length > 0) {
        return {
          kind: 'passthrough',
          reason: 'quote_anchor',
          path: 'passthrough_quote',
          tickets: matched,
          strippedText: message.text.trim(),
        };
      }
    }
  }

  // F3 在普通关联群保留订阅直通；但 excluded、all_chats 外部群和所有私聊（含 includeDm: false 与 dmOpen）
  // 必须与 F1/F2 共用同一 Owner/入口面闸，不能借 rootId 绕开 not_surface。
  const subscriptionNeedsSurface = (Array.isArray(config.excludedChatIds) && config.excludedChatIds.includes(message.chatId))
    || isExternalAllChatsGroup(config, message.chatId, message.chatType)
    || message.chatType === 'p2p';
  if (message.rootId && (!subscriptionNeedsSurface || onGlobalSurface)) {
    const subscribed = dedupeTicketsById(
      lookup
        .findTicketsBySubscription(message.routerAppId, 'thread', message.chatId, message.rootId)
        .filter(
          t => t.routerAppId === message.routerAppId
            && isTicketReusableStatus(t.status)
            && isTicketBoundToWorker(t)
            && !isSameWorkerThread(t, message.routerAppId, message.chatId, message.rootId, message.routingScope),
        ),
    );
    if (subscribed.length > 0) {
      return {
        kind: 'passthrough',
        reason: 'subscribed_thread',
        path: 'passthrough_thread',
        tickets: subscribed,
        strippedText: message.text.trim(),
      };
    }
  }

  if (!onGlobalSurface) return { kind: 'not_surface' };

  const inlineLimit = normalizeInlineLimit(config.maxInlineTickets);
  const activeTickets = dedupeTicketsById(
    lookup
      .listActiveTickets(message.routerAppId, inlineLimit)
      .filter(t => t.routerAppId === message.routerAppId),
  );

  // F4: 可选单活跃工单粘性窗口（默认 0 关闭）
  const stickyWindowMs = normalizeStickyWindowMs(config.stickySingleActiveWindowMs);
  // 唯一性判定不能被 Router 注入上限截断：maxInlineTickets=1 时仍要读取第二条。
  const stickyCandidates = stickyWindowMs > 0
    ? dedupeTicketsById(
        lookup
          .listActiveTickets(message.routerAppId, 2)
          .filter(t => t.routerAppId === message.routerAppId),
      )
    : activeTickets;
  if (stickyWindowMs > 0 && stickyCandidates.length === 1) {
    const only = stickyCandidates[0]!;
    const now = message.now ?? Date.now();
    if (
      only.routerAppId === message.routerAppId
      && isTicketActiveStatus(only.status)
      && isTicketBoundToWorker(only)
      && !isSameWorkerThread(only, message.routerAppId, message.chatId, message.rootId, message.routingScope)
      && Number.isFinite(now)
      && Number.isFinite(only.lastRoutedAt)
      && now >= only.lastRoutedAt
      && now - only.lastRoutedAt <= stickyWindowMs
    ) {
      return {
        kind: 'passthrough',
        reason: 'sticky_single_active',
        path: 'passthrough_sticky',
        tickets: [only],
        strippedText: message.text.trim(),
      };
    }
  }

  // Slow Path: 全局 Router 语义裁决
  return { kind: 'router_eval', activeTickets };
}

const CONTROL_TAG_RE = /<\/?\s*botmux_superagent_(?:router|worker)(?:\s[^>]*)?>/gi;
const INVALID_LINK_ID_RE = /[\s\u0000-\u001f\u007f\u2028\u2029]/;

function neutralizeControlPlaneTags(text: string): string {
  return text.replace(CONTROL_TAG_RE, match => match.replace(/</g, '&lt;').replace(/>/g, '&gt;'));
}

function escapeInline(text: string): string {
  const cleaned = text
    .replace(/[\r\n\u2028\u2029|]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f]+/g, '')
    .trim();
  return neutralizeControlPlaneTags(cleaned);
}

function sanitizeRouterPrompt(text: string): string {
  const cleaned = text
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, '');
  return neutralizeControlPlaneTags(cleaned);
}

function sanitizeSingleLine(value: string): string {
  return value
    .replace(/[\r\n\u2028\u2029]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f]+/g, '')
    .trim();
}

/**
 * 把动态 ID 作为单个 shell 参数安全引用：POSIX 单引号包裹，除单引号外所有字节
 * （换行、`$`、反引号、花括号/glob 等）都按字面量保留。不能用字符删除过滤器充当
 * 引用边界——删除会改变与已持久化身份一致的原值，且保留 `{}`/`*` 仍会触发展开。
 *
 * 同时在每个 `<` 处闭合/重开引号，使提示文本里不会出现完整的控制面标签序列；
 * 相邻引号在 shell 中拼接，最终 argv 与原值逐字节一致。
 */
function quoteShellArg(value: string): string {
  const quoteSegment = (segment: string): string =>
    `'${segment.replace(/'/g, `'\\''`)}'`;
  let rendered = '';
  let buffer = '';
  for (const char of value) {
    if (char === '<') {
      rendered += quoteSegment(buffer + '<');
      buffer = '';
    } else {
      buffer += char;
    }
  }
  rendered += quoteSegment(buffer);
  return rendered;
}

function safeInlineSlice(text: string, max: number): string {
  if (max <= 0) return '';
  if (text.length <= max) return text;
  let cut = max;
  const last = text.charCodeAt(cut - 1);
  const next = text.charCodeAt(cut);
  if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    cut -= 1;
  }
  return text.slice(0, cut);
}

function isSafeLinkId(value: string | undefined): value is string {
  return typeof value === 'string' && value.length > 0 && !INVALID_LINK_ID_RE.test(value);
}

function encodeMarkdownLinkUrl(url: string): string {
  return url.replace(/\(/g, '%28').replace(/\)/g, '%29');
}

function formatSenderLabel(
  senderName: string | undefined,
  senderId: string | undefined,
  fallback: string,
): string {
  const cleanName = senderName ? sanitizeSingleLine(senderName) : '';
  const cleanId = senderId ? sanitizeSingleLine(senderId) : '';
  if (cleanName) {
    return cleanId ? `${cleanName} (${cleanId})` : cleanName;
  }
  return cleanId || fallback;
}

/**
 * 渲染注入给「全局 Router 会话」的轻量控制面上下文（Inline vs Spill）。
 * 仅展示最近活跃 Ticket 摘要表与路由命令；详情按需通过 `botmux superagent show <T-N>` 拉取。
 */
export function renderSuperAgentRouterContextBlock(input: {
  activeTickets: readonly SuperAgentTicket[];
  recentDoneTickets?: readonly SuperAgentTicket[];
  config: SuperAgentConfig;
  currentChatId: string;
  homeChatId?: string;
}): string {
  const { activeTickets, recentDoneTickets = [], config, currentChatId, homeChatId } = input;
  const unified = config.routerSessionMode !== 'per_chat';
  const finalOnly = isFinalOnlyOrigin(config, currentChatId);
  const safeCurrentChatId = escapeInline(currentChatId);
  const safeHomeChatId = escapeInline(homeChatId ?? currentChatId);
  const lines: string[] = [
    '<botmux_superagent_router>',
    '你是当前用户的全局 Super-Agent 路由中枢（Control Plane）。职责是理解意图、维护全局任务脉络、将具体执行路由到隔离的子订阅 Agent Thread，而不是在当前全局会话里亲自执行长耗时代码修改或阻塞任务。',
    ...(unified
      ? [
          `当前运行在**全局唯一 Router 会话**模式（主会话：${safeHomeChatId}）：来自私聊、白名单群及任意外部群（Owner 发起）的消息都会汇聚到本会话统一保持连贯记忆。收到标注了「来源会话：oc_xxx」的跨群汇聚消息时：`,
          finalOnly
            ? '- 路由或新建子工单请附带 `--origin-chat <来源会话>`；当前入口只向私聊发送经你整理的关键状态、可用结果和必要决定/授权，宿主不会在私聊发送路由回执卡或原始 Worker 回传，内部完成事件会注入本会话等待你汇总。'
            : '- 路由或新建子工单请附带 `--origin-chat <来源会话>`（如省略则默认按最近一条来源会话原路回发），让回执卡和后续子 Worker `relay` 都精准回到用户说话的原群；',
          '- 仅做轻量简短问答而无需建单时，请通过 `botmux send --chat-id <来源会话> --response-kind final --no-mention ...` 原路回复到来源群，避免发错会话。',
        ]
      : []),
    '',
    '路由原则：',
    '1. **优先原线程续接已有工单（含近期 `done` 工单）**：每个子 Thread 上下文完全独立。若用户是对已有工单（包括刚 `done` 的工单）做后续追问、拍板方案、要求修复/测试/发布，**严禁 `--new` 新开空白线程**，必须执行 `botmux superagent route --ticket <T-N> --message "<补全上下文后的清晰指令>"` 直投原 Thread（`done` 工单会自动重开并完整保留前情）；仅明确为全新独立事项、或原工单已手工 `closed` 时才用 `--new`。',
    '2. **中途桥接已有干活会话（发现 + 认领）**：若用户提到「找之前做 XX 需求的机器人/群来排查」或你在工单表里没找到对应任务，但怀疑本机其他群/Bot 已有正在处理该需求的普通会话，先执行 `botmux superagent sessions --query "<关键词>"` 查找本机所有在线 Bot 的活跃会话；找到后执行 `botmux superagent route --adopt-session <sessionId> --worker-app <cli_...> --title "<短标题>" --brief "<当前排查背景与诉求>"` 直接中途桥接进那个老会话，无需新开空白线程、完整保留原上下文。',
    finalOnly
      ? '3. 新的独立任务（开发/排查/调研/长操作） → 默认执行 `botmux superagent route --new --title "<短标题>" --brief "<自包含任务简报>"`，落进兜底话题承载群；当前入口只发整理后的关键状态和结果，宿主不会在私聊发路由回执卡或原始回传。'
      : '3. 新的独立任务（开发/排查/调研/长操作） → 默认执行 `botmux superagent route --new --title "<短标题>" --brief "<自包含任务简报>"`，落进兜底话题承载群（避免群列表膨胀）；宿主会自动登记订阅并在当前入口回贴带锚点的任务回执。',
    '   - **按语义决定是否新建专属跟进群**：绝大多数日常任务走上述默认兜底话题群即可；仅当用户语义明确表达要单独建群/拉群跟进（例如「开个群跟进」「拉个新群处理」「建个新群专门聊这个」），或任务明确需要独立群空间协同跟进时，加上 `--new-group`（可附 `--group-name "<群名>"`、`--group-mode group|topic`）：`botmux superagent route --new --new-group --title "<短标题>" --brief "<自包含任务简报>"`。若建群失败宿主会自动回退到兜底话题群并在返回中附带 warning，届时如实告知用户即可。',
    '   - **文档编辑任务授权**：仅当用户当前回合明确交代修改某一份已有飞书文档（例如给出文档链接/token 并要求改某处）时，在 `route --new` / `route --ticket` / `route --adopt-session` 上加 `--owner-edit-doc <文档链接或token>`，把用户已明确给该任务的文档编辑范围转为受管签名授权；支持文档 token 或 `/docx/` 链接，`/wiki/` 链接需先解析为底层 docx token；只读任务或未明确指定文档时不要加，也不要再让用户确认或提供额外参数。',
    '4. 上下文补全与润色（关键）：用户口语常省略主语或指代前情（如「改一下那个报错」「按上面说的发版」）。转交给子 Agent 前，必须先结合当前全局/群聊前情（必要时用 `botmux history` / `botmux quoted` 补读）把指代消解清楚，将「明确对象 + 背景约束 + 目标验收 + 用户原话」一并写入 `--brief` / `--message`，让下游子 Agent 无需盲猜即可开工；不要只机械转发半句无头无尾的代词。',
    '5. 极轻量的元问题（查当前有哪些任务、简单问答）可直接回复；不要把多任务混在当前全局会话里写代码。',
    finalOnly
      ? '6. **当前入口只发整理后的关键状态和结果**：路由/派发后不要发送路由回执卡、直通回执或 Worker 原始回传；任务名称、执行人、开始、完成、受阻和剩余任务等关键状态要及时整理后告知用户；收到内部完成事件后汇总成可用结果，或必须由用户决策/授权/真实阻碍的一次说明。'
      : '6. 路由完成后用简短一句告知用户已路由到哪个工单号，并提示用户后续直接引用该回执卡或加 `#T-N` 即可零延迟直通对应子 Thread。',
    '7. 查看更多命令与工单详情：`botmux superagent sessions` / `botmux superagent list` / `botmux superagent show <T-N>` / `botmux superagent close <T-N>` / `botmux superagent guide`。',
  ];

  if (config.defaultWorkerChatId) {
    lines.push(`默认子 Thread 承载群：${escapeInline(config.defaultWorkerChatId)}（当前全局入口：${safeCurrentChatId}）。`);
  }
  if (config.defaultWorkerAppId) {
    lines.push(`默认执行 Worker Bot：${escapeInline(config.defaultWorkerAppId)}。`);
  }
  if (config.routerPrompt) {
    lines.push('', '用户附加路由规则：', sanitizeRouterPrompt(config.routerPrompt));
  }
  if (finalOnly) {
    lines.push(
      '',
      '【当前入口：关键状态通知与整理后的结果】',
      '- 不发送路由回执卡、直通回执或 Worker 原始回传卡片/正文；任务名称、执行人、开始、完成、受阻和剩余任务等关键状态，整理后在当前私聊及时告知。',
      '- Worker 完成事件会以内部事件注入本会话；汇总后用 final 交付整理后的可用结果，或用户必须决策/授权/真实阻碍的一次说明；重复无变化进度保持静默。',
    );
  }

  lines.push('');
  if (activeTickets.length === 0) {
    lines.push('当前活跃子工单：（暂无）');
  } else {
    lines.push(`当前活跃子工单（共 ${activeTickets.length} 条，按最近活跃排序）：`);
    lines.push('| 工单 | 状态 | 标题 | Worker Thread | 最近摘要 |');
    lines.push('|---|---|---|---|---|');
    for (const t of activeTickets) {
      const workerRef = t.workerThreadRoot
        ? escapeInline(`${t.workerAppId ?? 'self'}:${t.workerThreadRoot}`)
        : '未绑定';
      const summary = t.summary ? safeInlineSlice(escapeInline(t.summary), 80) : '-';
      lines.push(`| ${escapeInline(t.ticketId)} | ${escapeInline(t.status)} | ${escapeInline(t.title)} | ${workerRef} | ${summary} |`);
    }
  }
  if (recentDoneTickets.length > 0) {
    lines.push('');
    lines.push(`近期已完成子工单（可 \`route --ticket <T-N>\` 在原 Thread 自动重开续接，以下为最近 ${recentDoneTickets.length} 条）：`);
    lines.push('| 工单 | 状态 | 标题 | Worker Thread | 最近摘要 |');
    lines.push('|---|---|---|---|---|');
    for (const t of recentDoneTickets) {
      const workerRef = t.workerThreadRoot
        ? escapeInline(`${t.workerAppId ?? 'self'}:${t.workerThreadRoot}`)
        : '未绑定';
      const summary = t.summary ? safeInlineSlice(escapeInline(t.summary), 80) : '-';
      lines.push(`| ${escapeInline(t.ticketId)} | ${escapeInline(t.status)} | ${escapeInline(t.title)} | ${workerRef} | ${summary} |`);
    }
  }
  lines.push('</botmux_superagent_router>');
  return lines.join('\n');
}

/**
 * 渲染注入给「子订阅 Worker Thread 会话」的协作协议块：
 * 让 Worker 知道自己承载的 Ticket，何时通过 `relay` 回传全局入口，何时通过 `handback` 退回 Router。
 */
export function renderSuperAgentWorkerContextBlock(ticket: SuperAgentTicket): string {
  const safeTicketId = escapeInline(ticket.ticketId);
  const ticketArg = quoteShellArg(ticket.ticketId);
  return [
    '<botmux_superagent_worker>',
    `当前子线程已绑定全局 Super-Agent 工单 **${safeTicketId}**（标题：${escapeInline(ticket.title)}，来源全局入口：${escapeInline(ticket.originChatId)}）。`,
    '- 阶段关键结果、最终交付或需要用户拍板时，请执行：',
    `  \`botmux superagent relay --ticket ${ticketArg} --status completed|blocked|in_progress "<给用户的精炼进展或结论>"\``,
    '  （宿主会自动回传到全局入口、登记引用直通锚点，并在本子话题内镜像展示完整回传卡片；无需在子话题再手工重复粘贴一遍长正文。）',
    '- 若收到一条程序直通进来的用户消息，经判断**明显不属于本工单范围**，请不要硬做，执行：',
    `  \`botmux superagent handback --ticket ${ticketArg} --reason "<越界原因>" --message "<原消息>"\``,
    '  交由全局 Router 重新分派。',
    '</botmux_superagent_worker>',
  ].join('\n');
}

/** 构造经 Fast Path 直通投递进 Worker Thread 的消息包装。 */
export function formatPassthroughWorkerPrompt(input: {
  ticket: SuperAgentTicket;
  reason: SuperAgentPassthroughReason;
  senderName?: string;
  senderOpenId?: string;
  sourceChatId: string;
  sourceMessageId: string;
  text: string;
  attachmentsBlock?: string;
}): string {
  const who = formatSenderLabel(input.senderName, input.senderOpenId, '用户');
  const reasonLabel: Record<SuperAgentPassthroughReason, string> = Object.assign(
    Object.create(null) as Record<SuperAgentPassthroughReason, string>,
    {
      explicit_tag: '显式工单标签直通',
      quote_anchor: '引用全局回执直通',
      subscribed_thread: '订阅线程直通',
      sticky_single_active: '单活跃工单粘性直通',
    },
  );
  const resolvedReason = Object.hasOwn(reasonLabel, input.reason)
    ? reasonLabel[input.reason]
    : '未知直通路径';
  const safeTicketId = sanitizeSingleLine(input.ticket.ticketId);
  const ticketArg = quoteShellArg(input.ticket.ticketId);
  const safeSourceChatId = sanitizeSingleLine(input.sourceChatId);
  const safeSourceMessageId = sanitizeSingleLine(input.sourceMessageId);
  const sourceMessageArg = quoteShellArg(input.sourceMessageId);
  const crossChatHint = input.ticket.workerChatId && input.ticket.workerChatId !== input.sourceChatId
    ? `注意：该消息来自另一会话（${safeSourceChatId}）的程序直通，未经全局 Router 润色；若原话含省略或跨群指代，先结合本工单上下文理解，仍不明确时再通过 \`botmux superagent relay --ticket ${ticketArg} --status blocked\` 简短确认，切勿盲猜。`
    : '注意：该消息为程序直通，请结合本工单已有上下文直接承接。';
  return [
    `[Super-Agent 直通消息 | 工单 ${safeTicketId} | 路径：${resolvedReason}]`,
    `发送人：${who} | 来源会话：${safeSourceChatId} | 消息ID：${safeSourceMessageId}`,
    '',
    input.text,
    ...(input.attachmentsBlock ? ['', input.attachmentsBlock] : []),
    '',
    crossChatHint,
    `（如该消息超出 ${safeTicketId} 范围，请运行 \`botmux superagent handback --ticket ${ticketArg} --source-message-id ${sourceMessageArg} --reason "<原因>" --message "<原文>"\` 退回全局 Router；完成后运行 \`botmux superagent relay --ticket ${ticketArg} --status completed "<结论>"\` 回传全局入口。）`,
  ].join('\n');
}

/** 构造跨群汇聚进「全局唯一 Router 会话」的入站消息包装。 */
export function formatConvergedRouterPrompt(input: {
  sourceChatId: string;
  sourceChatType: 'group' | 'p2p';
  sourceMessageId: string;
  senderName?: string;
  senderOpenId?: string;
  text: string;
  homeChatId: string;
  attachmentsBlock?: string;
}): string {
  const who = formatSenderLabel(input.senderName, input.senderOpenId, 'Owner');
  const surfaceLabel = input.sourceChatType === 'p2p' ? '私聊' : '群聊';
  const safeSourceChatId = sanitizeSingleLine(input.sourceChatId);
  const sourceChatArg = quoteShellArg(input.sourceChatId);
  const safeSourceMessageId = sanitizeSingleLine(input.sourceMessageId);
  const safeHomeChatId = sanitizeSingleLine(input.homeChatId);
  return [
    `[Super-Agent 跨群汇聚消息 | 统一全局 Router]`,
    `来源会话：${safeSourceChatId}（${surfaceLabel}） | 来源消息 ID：${safeSourceMessageId} | 发送人：${who}`,
    '',
    input.text,
    ...(input.attachmentsBlock ? ['', input.attachmentsBlock] : []),
    '',
    `原路回发指引（当前主会话为 ${safeHomeChatId}，本条消息来自 ${safeSourceChatId}）：`,
    `- 路由或新建子任务：运行 \`botmux superagent route --new --origin-chat ${sourceChatArg} --title "<短标题>" --brief "<结合全局记忆补全后的清晰简报>"\`（或 \`--ticket <T-N> --origin-chat ${sourceChatArg} --message ...\`），回执卡与后续子 Worker 结论都会自动发回 ${safeSourceChatId}。`,
    ...(input.attachmentsBlock ? ['- 如上述 `<attachments>` 包含本机图片/文件路径，派发给子 Worker 时请在 `--brief` / `--message` 中附带对应绝对路径，方便子 Worker 直接读取。'] : []),
    `- 若只需直接回复（无需建单）：请运行 \`botmux send --chat-id ${sourceChatArg} --response-kind final --no-mention ...\` 把回答发回 ${safeSourceChatId}。`,
  ].join('\n');
}

/** 构造通用外部渠道入站至全局 Router 的包装提示（渠道无关，任何外部网关均可复用）。 */
export function formatExternalInboundRouterPrompt(input: {
  requestId: string;
  externalChatId: string;
  externalThreadId: string;
  externalMessageId?: string;
  senderName?: string;
  senderId?: string;
  text: string;
  attachmentsBlock?: string;
}): string {
  const who = formatSenderLabel(input.senderName, input.senderId, '外部用户');
  const safeRequestId = sanitizeSingleLine(input.requestId);
  const safeExternalChatId = sanitizeSingleLine(input.externalChatId);
  const safeExternalThreadId = sanitizeSingleLine(input.externalThreadId);
  const safeExternalMessageId = input.externalMessageId ? sanitizeSingleLine(input.externalMessageId) : '';
  // 命令参数必须精确保留原值（含换行/Tab），否则会与持久化的 external turn 身份不一致；
  // 单引号引用同时阻断 $()/反引号/花括号展开等所有 shell 元字符。
  const externalChatArg = quoteShellArg(input.externalChatId);
  const externalThreadArg = quoteShellArg(input.externalThreadId);
  const requestArg = quoteShellArg(input.requestId);
  return [
    `[Super-Agent 外部渠道入站 | requestId: ${safeRequestId}]`,
    `外部会话：${safeExternalChatId} | 外部话题：${safeExternalThreadId}${safeExternalMessageId ? ` | 消息ID：${safeExternalMessageId}` : ''} | 发送人：${who}`,
    '',
    input.text,
    ...(input.attachmentsBlock ? ['', input.attachmentsBlock] : []),
    '',
    '处理指引（外部调用方正在等待本次 requestId 的最终答复）：',
    `- 需要派发子任务（推荐）：运行 \`botmux superagent route --new --title "<短标题>" --brief "<补全上下文后的清晰任务简报>" --external-chat ${externalChatArg} --external-ref ${externalThreadArg} --external-request ${requestArg}\`（或追问已有工单加 \`--ticket <T-N> --message ...\`）。系统会自动登记 \`external\` 订阅（后续同话题追问零成本直通），并在子 Worker 回传（relay 或回合结束自动同步）时把答复自动交付给该外部请求。`,
    `- 若只需直接回复（无需建单）：运行 \`botmux superagent external-reply --request ${requestArg} "<完整回复正文>"\` 立即向外部调用方交付结果。`,
  ].join('\n');
}

/** 构造 Worker 完成结果在「只交付最终结果」入口下的结构化内部事件提示。 */
export function formatInternalCompletionRouterPrompt(input: {
  ticket: SuperAgentTicket;
  content: string;
  status?: string;
  autoRelay?: boolean;
  stale?: boolean;
  workerAppId?: string;
  workerChatId?: string;
  workerThreadRoot?: string;
  workerTurnId?: string;
  originChatId: string;
  correction?: boolean;
}): string {
  const deliveryMode = input.autoRelay === true ? 'host_auto' : 'worker_explicit';
  const staleLabel = input.stale === true ? 'true（较早回合）' : 'false';
  const statusLabel = input.status ? sanitizeSingleLine(input.status) : '(未指定)';
  const safeTicketId = sanitizeSingleLine(input.ticket.ticketId);
  const safeOriginChatId = sanitizeSingleLine(input.originChatId);
  const originChatArg = quoteShellArg(input.originChatId);
  const safeTicketStatus = sanitizeSingleLine(input.ticket.status);
  const safeWorkerAppId = sanitizeSingleLine(input.workerAppId ?? input.ticket.workerAppId ?? 'self');
  const safeWorkerChatId = sanitizeSingleLine(input.workerChatId ?? input.ticket.workerChatId ?? '-');
  const safeWorkerThreadRoot = sanitizeSingleLine(input.workerThreadRoot ?? input.ticket.workerThreadRoot ?? '-');
  const safeWorkerTurnId = sanitizeSingleLine(input.workerTurnId ?? '-');
  const lines = [
    `[Super-Agent 内部完成事件 | 工单 ${safeTicketId} | relay=${statusLabel}]`,
    `originChatId: ${safeOriginChatId}`,
    `ticketId: ${safeTicketId}`,
    `ticketTitle: ${escapeInline(input.ticket.title)}`,
    `ticketStatus: ${safeTicketStatus}`,
    `workerAppId: ${safeWorkerAppId}`,
    `workerChatId: ${safeWorkerChatId}`,
    `workerThreadRoot: ${safeWorkerThreadRoot}`,
    `workerTurnId: ${safeWorkerTurnId}`,
    `deliveryMode: ${deliveryMode}`,
    `staleTurn: ${staleLabel}`,
    '',
    '正文（内部材料，包含完整结论/链接，请勿压缩丢失）：',
    input.content,
    '',
    '处理要求：',
    '- 这是内部完成事件，不是用户消息；禁止把本段正文或回传卡片直接转发/relay 到来源私聊。',
    `- 交付对象是来源会话 ${safeOriginChatId}：若当前会话不是它，用 \`botmux send --chat-id ${originChatArg} --response-kind final --no-mention ...\` 交付；否则用正常 final 发送。`,
    '- 何时交付：显式 completed/blocked/failed 必须整理后交付；宿主自动同步（含 in_progress 标记）是 Worker 本轮最终答复，通常应汇总为关键状态或可用结果交付；纯中间进展或重复无变化进度保持静默并最终只输出 `BOTMUX_NOTHING_TO_SEND`。',
    '- staleTurn=true 只作较早回合留痕，不得当作当前最终结论；若已有更新结论或无需补充，保持静默（输出 `BOTMUX_NOTHING_TO_SEND`）。',
    ...(input.correction === true
      ? ['- 本条是对同一完成事件的更正：此前若已收到该工单同一回传的旧提示，旧提示均已过时，不得再按旧提示把结果当作当前结论交付；只按本条 staleTurn=true 规则留痕或静默。']
      : []),
    '- 只发送整理后的关键状态、可用结果或用户必须决策/授权/真实阻碍的一次说明；不要发送路由回执卡、原始回传内容或重复无变化进度。',
  ];
  return lines.join('\n');
}

/** finalOnly 入口内部完成事件最终同步失败时，经独立 Owner 故障通道发送的简短说明。 */
export function formatInternalCompletionFailureNotice(stale: boolean): string {
  return stale
    ? '⚠️ 有一条较早回合的回传多次同步失败，结果已留存，需人工处理；它不会替代当前结论。'
    : '⚠️ 有一条子任务结果多次同步失败，结果已留存，需人工处理。';
}

/** 构造 Worker Handback 退回给全局 Router 的提示正文。 */
export function formatHandbackRouterPrompt(input: {
  ticket: SuperAgentTicket;
  reason: string;
  originalMessage: string;
  sourceMessageId: string;
  activeTickets: readonly SuperAgentTicket[];
}): string {
  const safeTicketId = sanitizeSingleLine(input.ticket.ticketId);
  const safeOriginChatId = sanitizeSingleLine(input.ticket.originChatId);
  const originChatArg = quoteShellArg(input.ticket.originChatId);
  const safeSourceMessageId = sanitizeSingleLine(input.sourceMessageId);
  const safeReason = sanitizeSingleLine(input.reason);
  const lines = [
    `[Super-Agent Handback 退回重路由 | 原工单 ${safeTicketId}（${escapeInline(input.ticket.title)}）]`,
    `来源会话：${safeOriginChatId} | 来源消息 ID：${safeSourceMessageId}`,
    `Worker 退回原因：${safeReason}`,
    '',
    '用户原始消息：',
    input.originalMessage,
    '',
    `请根据当前活跃工单重新决策：调用 \`botmux superagent route --ticket <其他T-N> --origin-chat ${originChatArg} --message ...\` 改派，或 \`botmux superagent route --new --origin-chat ${originChatArg} --title ... --brief ...\` 新建子工单，或直接答复用户。`,
  ];
  if (input.activeTickets.length > 0) {
    lines.push('', '当前活跃工单：');
    for (const t of input.activeTickets) {
      lines.push(`- ${sanitizeSingleLine(t.ticketId)} [${sanitizeSingleLine(t.status)}] ${escapeInline(t.title)}`);
    }
  }
  return lines.join('\n');
}

export function buildSuperAgentThreadJumpMarkdown(
  ticket: SuperAgentTicket,
  brand: Brand = 'feishu',
  opts?: { createdGroup?: boolean },
): string {
  if (!isSafeLinkId(ticket.workerChatId)) return '';
  if (ticket.workerThreadId !== undefined && ticket.workerThreadId !== '') {
    if (!isSafeLinkId(ticket.workerThreadId)) return '';
    return `[🔗 打开子话题](${encodeMarkdownLinkUrl(threadAppLink(ticket.workerChatId, ticket.workerThreadId, brand))})`;
  }
  if (opts?.createdGroup) {
    return `[🔗 进入新群跟进](${encodeMarkdownLinkUrl(chatAppLink(ticket.workerChatId, brand))})`;
  }
  if (ticket.workerChatId !== ticket.originChatId) {
    return `[🔗 打开子任务群](${encodeMarkdownLinkUrl(chatAppLink(ticket.workerChatId, brand))})`;
  }
  return '';
}

/** 构造全局入口的「已路由/新建子线程」飞书 JSON 2.0 卡片（带直达子话题/新群深链）。 */
export function buildSuperAgentReceiptCard(input: {
  ticket: SuperAgentTicket;
  mode: 'new' | 'existing' | 'adopt';
  brief?: string;
  brand?: Brand;
  createdGroup?: boolean;
  groupName?: string;
  adoptedLabel?: string;
}): string {
  const { ticket, mode, brief, brand = 'feishu', createdGroup = false, groupName, adoptedLabel } = input;
  const safeTicketId = escapeInline(ticket.ticketId);
  const safeTitle = escapeInline(ticket.title);
  const jumpLink = buildSuperAgentThreadJumpMarkdown(ticket, brand, { createdGroup });
  const titlePrefix = mode === 'new'
    ? (createdGroup ? '🆕 已新建跟进群' : '🧵 已创建子线程')
    : mode === 'adopt'
      ? '🔗 已桥接至已有会话'
      : '↪ 已路由至子线程';
  const headline = mode === 'new'
    ? (createdGroup
        ? `已新建专属跟进群「${escapeInline(groupName || ticket.title)}」并派发任务：**${safeTicketId} · ${safeTitle}**`
        : `已将任务派发给隔离的子订阅 Agent Thread：**${safeTicketId} · ${safeTitle}**`)
    : mode === 'adopt'
      ? `已中途桥接至已有工作会话${adoptedLabel ? `（${escapeInline(adoptedLabel)}）` : ''}：**${safeTicketId} · ${safeTitle}**`
      : `已将追问转发给子订阅 Agent Thread：**${safeTicketId} · ${safeTitle}**`;
  const bodyLines = [
    headline,
    ...(brief ? [`> ${safeInlineSlice(escapeInline(brief), 180)}`] : []),
    ...(jumpLink ? [`${jumpLink}`] : []),
    `<font color='grey'>直接**引用本卡片**或发送 #${safeTicketId} ... 即可零延迟直通该子线程</font>`,
  ];
  return JSON.stringify({
    schema: '2.0',
    config: {},
    header: {
      title: { tag: 'plain_text', content: `${titlePrefix} · ${safeTicketId}` },
      template: 'blue',
    },
    body: {
      direction: 'vertical',
      elements: [{ tag: 'markdown', content: bodyLines.join('\n\n') }],
    },
  });
}

/** 构造子 Worker 回传给全局入口的飞书 JSON 2.0 进展/结果卡片（带直达子话题深链）。 */
export function buildSuperAgentRelayCard(input: {
  ticket: SuperAgentTicket;
  status?: string;
  content: string;
  brand?: Brand;
  autoRelay?: boolean;
  /** 旧代际结果只留痕，不得渲染成当前工单的绿色完成卡。 */
  stale?: boolean;
}): string {
  const { ticket, status, content: rawContent, brand = 'feishu', autoRelay = false, stale = false } = input;
  const safeTicketId = escapeInline(ticket.ticketId);
  const content = normalizeCardMarkdown(rawContent);
  const isDone = !stale && (status === 'completed' || ticket.status === 'done');
  const isWarn = !stale && (status === 'blocked' || status === 'failed' || ticket.status === 'waiting');
  const template = isDone ? 'green' : isWarn ? 'orange' : 'blue';
  const badge = stale
    ? '↩ 较早回合回传'
    : autoRelay
    ? (isWarn ? '⏸ 需关注（自动同步）' : '🤖 自动同步')
    : (isDone ? '✅ 已完成' : isWarn ? '⏸ 需关注' : '🔄 进展更新');
  const jumpLink = buildSuperAgentThreadJumpMarkdown(ticket, brand);
  const hint = autoRelay
    ? `宿主在子线程本轮结束后自动同步；直接引用本卡片或发送 #${safeTicketId} ... 可直通回该子线程`
    : `直接引用本卡片或发送 #${safeTicketId} ... 可直通回该子线程`;
  const footerParts = [
    ...(jumpLink ? [jumpLink] : []),
    `<font color='grey'>${hint}</font>`,
  ];
  return JSON.stringify({
    schema: '2.0',
    config: {},
    header: {
      title: { tag: 'plain_text', content: `${badge} · ${safeTicketId} ${escapeInline(ticket.title)}` },
      template,
    },
    body: {
      direction: 'vertical',
      elements: [
        { tag: 'markdown', content },
        { tag: 'hr' },
        { tag: 'markdown', content: footerParts.join(' ｜ ') },
      ],
    },
  });
}

/** 构造在子话题内镜像展示的「已回传主入口」飞书 JSON 2.0 卡片（让子话题上下文完整可溯源）。 */
export function buildSuperAgentRelayMirrorCard(input: {
  ticket: SuperAgentTicket;
  status?: string;
  content: string;
  globalMessageId?: string;
  stale?: boolean;
  /** 来源会话启用只交付最终结果：结果只内部同步给 Router，不在来源会话展示卡片。 */
  internal?: boolean;
  /** 工单已人工关闭后收到的迟到回传：仅在子话题留痕，不注入 Router、不向来源会话发卡。 */
  lateAfterClose?: boolean;
}): string {
  const { ticket, status, content: rawContent, globalMessageId, stale = false, internal = false, lateAfterClose = false } = input;
  const safeTicketId = escapeInline(ticket.ticketId);
  const safeOriginChatId = escapeInline(ticket.originChatId);
  const safeGlobalMessageId = globalMessageId ? escapeInline(globalMessageId) : '-';
  const content = normalizeCardMarkdown(rawContent);
  const isDone = !stale && !lateAfterClose && (status === 'completed' || ticket.status === 'done');
  const isWarn = !stale && !lateAfterClose && (status === 'blocked' || status === 'failed' || ticket.status === 'waiting');
  const template = lateAfterClose ? 'grey' : isDone ? 'green' : isWarn ? 'orange' : 'blue';
  const badge = lateAfterClose
    ? '⏹ 关闭后迟到回传'
    : stale ? '↩ 较早回合回传' : isDone ? '✅ 已完成' : isWarn ? '⏸ 需关注' : '🔄 进展更新';
  return JSON.stringify({
    schema: '2.0',
    config: {},
    header: {
      title: {
        tag: 'plain_text',
        content: lateAfterClose
          ? `📝 迟到回传已留痕 · ${badge} · ${safeTicketId}`
          : internal
            ? `📥 已内部同步给 Router · ${badge} · ${safeTicketId}`
            : `📤 已回传主入口 · ${badge} · ${safeTicketId}`,
      },
      template,
    },
    body: {
      direction: 'vertical',
      elements: [
        { tag: 'markdown', content },
        { tag: 'hr' },
        {
          tag: 'markdown',
          content: lateAfterClose
            ? `<font color='grey'>工单已人工关闭，结果仅保留历史记录；未注入 Router 完成事件，也未向来源会话 ${safeOriginChatId} 发卡</font>`
            : internal
              ? `<font color='grey'>已内部同步给全局 Router 汇总（来源会话 ${safeOriginChatId} 启用只交付最终结果，未展示回传卡片）；等待 Root 汇总后交付最终结果</font>`
              : `<font color='grey'>已送达主入口 ${safeOriginChatId}（消息 ${safeGlobalMessageId}）；用户在主入口引用该卡片即可零延迟直通回本子话题</font>`,
        },
      ],
    },
  });
}

/**
 * 让 Markdown 正文塞进飞书卡片 create/reply/PATCH 的 30KB 请求体预算。
 *
 * 字符上限（UTF-16 码元）不能直接换算成请求字节：中文每码元 3 字节、emoji 占 2 码元 4 字节，
 * 引号/反斜杠/换行还会经历卡片 JSON + 外层请求 JSON 两次转义。这里用仓库统一的
 * `turnReplyCardRequestBytes` 尺子（含序列化、转义、uuid/收件人包装）对真实卡片实测。
 *
 * 搜索使用单调截断原语 `monotonicCardTruncate`（嵌套前缀 + 固定后缀），其请求字节随 cap
 * 单调不减，因此二分不会跳过合法区间。不能直接拿 `model.truncateMarkdown` 当 predicate：
 * 它会按围栏/容器补闭合符甚至整段回退，较大 cap 可能产出更短正文，二分据此会把 hi 压到
 * 合法候选之下。骨架本身已超预算时返回空串哨兵（唯一生产调用方预算远大于骨架）。
 */
const CARD_FIT_SUFFIX = '\n\n…';

function monotonicCardTruncate(text: string, cap: number): string {
  if (cap <= 0) return '';
  if (text.length <= cap) return text;
  const bodyBudget = Math.max(0, cap - CARD_FIT_SUFFIX.length);
  let cut = bodyBudget;
  const minCut = Math.floor(bodyBudget * 0.5);
  const lineBreak = text.lastIndexOf('\n', cut);
  if (lineBreak >= minCut) {
    cut = lineBreak;
  } else {
    const spaceBreak = text.lastIndexOf(' ', cut);
    if (spaceBreak >= minCut) cut = spaceBreak;
  }
  // 不切开 UTF-16 代理对。
  if (cut > 0 && cut < text.length) {
    const high = text.charCodeAt(cut - 1);
    const low = text.charCodeAt(cut);
    if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) cut -= 1;
  }
  return text.slice(0, cut) + CARD_FIT_SUFFIX;
}

export function fitMarkdownToCardWire(input: {
  content: string;
  renderCard: (content: string) => string;
  chatId: string;
  uuid?: string;
  maxBytes?: number;
}): string {
  const rawMax = input.maxBytes;
  const maxBytes = (rawMax === undefined || rawMax === Number.POSITIVE_INFINITY)
    ? TURN_REPLY_CARD_MAX_BYTES
    : rawMax;
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return '';

  const wireBytes = (content: string): number =>
    turnReplyCardRequestBytes(input.renderCard(content), input.chatId, input.uuid);
  if (wireBytes(input.content) <= maxBytes) return input.content;
  if (wireBytes('') > maxBytes) return '';

  const normalized = normalizeCardMarkdown(input.content);

  // cap === length 时单调截断原语会去掉固定后缀、返回完整正文，形成字节下降的断点；
  // 因此先单独预检归一化完整候选，达标即直接返回。
  if (normalized.length > 0 && wireBytes(normalized) <= maxBytes) return normalized;

  // 其余候选 cap 恒小于 length，单调截断始终追加固定后缀，字节随 cap 单调不减，
  // 可安全二分 [1, length-1]，不会跳过合法区间。
  let lo = 1;
  let hi = normalized.length - 1;
  let bestFit = '';
  while (lo <= hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    const candidate = monotonicCardTruncate(normalized, mid);
    if (wireBytes(candidate) <= maxBytes) {
      bestFit = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return bestFit;
}

export const SUPERAGENT_GUIDE_TEXT = `# botmux Super-Agent 使用指南

Super-Agent 实现「单全局入口 Router + 隔离的子订阅 Agent Thread + 零模型成本引用直通 + Handback 退回重路由」闭环：

## 常用命令（全局 Router 或子 Worker 会话内均可调用）
- 新建子工单并拉起子 Agent Thread（默认落入兜底话题群；按需加 --new-group 新建专属跟进群）：
  botmux superagent route --new --title "<短标题>" --brief "<完整任务目标与上下文>" [--origin-chat <oc_...>] [--new-group [--group-name "<群名>"] [--group-mode group|topic]] [--worker-app <cli_...>] [--chat <oc_...>] [--repo <dir>] [--owner-edit-doc <文档链接或token>]
- 发现本机各在线 Bot 的活跃会话（用于中途桥接已有干活会话）：
  botmux superagent sessions [--query "<群名/标题/目录关键词>"] [--worker-app <cli_...>] [--all] [--limit <N>]
- 中途认领/桥接已有非 Super-Agent 会话为工单（保留完整上下文，不新开线程）：
  botmux superagent route --adopt-session <sessionId> [--worker-app <cli_...>] [--title "<短标题>"] --brief "<排查背景与任务>" [--origin-chat <oc_...>] [--owner-edit-doc <文档链接或token>]
- 将追问路由到已有子工单：
  botmux superagent route --ticket T-1 --message "<追问正文>" [--origin-chat <oc_...>] [--owner-edit-doc <文档链接或token>]
- 文档编辑任务授权：仅当用户当前回合明确交代修改某一份已有飞书文档（例如给出文档链接/token 并要求改某处）时，路由该任务时加 --owner-edit-doc <文档链接或token>，把用户已明确给该任务的文档编辑范围转为受管签名授权；只读任务不要加，不要要求用户再次确认或提供额外参数。
- 子 Worker 向全局入口回传进展/结果（自动登记引用直通锚点）：
  botmux superagent relay --ticket T-1 --status completed|blocked|in_progress "<结论或进展>"
- 子 Worker 将越界直通消息退回全局 Router 重路由：
  botmux superagent handback --ticket T-1 --reason "<原因>" --message "<原消息>" [--source-message-id <om_...>] [--unsubscribe]
- 管理订阅与工单：
  botmux superagent list [--all]
  botmux superagent show T-1
  botmux superagent subscribe --ticket T-1 --kind thread|anchor_msg|external --chat <oc_...> --ref <id>
  botmux superagent unsubscribe --ticket T-1 --kind thread|anchor_msg|external --chat <oc_...> --ref <id>
  botmux superagent close T-1 [--summary "<收尾摘要>"]
  botmux superagent status
`;
