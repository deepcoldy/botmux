/**
 * 频道里的 Super-Agent 路由：Ticket = 帖子。
 *
 * 复用 `src/core/superagent/model.ts` 的纯领域函数（工单号解析、状态判定），
 * 把飞书的「全局入口 + 子话题」两层结构映射到企微频道：
 *
 *   全局入口（私聊 / 群里 @ 机器人）        频道
 *   ─────────────────────────────────  →  ────────────────────────────────
 *   Ticket T-1                         →  帖子 post_id（独立 CLI 会话）
 *   引用回执卡（parentId 锚点）         →  回复该帖（topic_reply_event 带 post_id）
 *   #T-1 显式标签（跨帖改派）           →  正文写 #T-1（同样；唯一能跨帖的入口）
 *   已订阅 thread                       →  订阅 topic_id
 *   粘性单活跃工单                      →  同一个人连续发帖时粘到当前 Ticket
 *
 * 关键差异：频道的「回复」是**强归属**（回复事件直接带 post_id），比飞书的
 * 引用锚点更确定，所以 F2 在频道里判断成本更低；`#T-N` 因此退化成例外处理
 * —— 只在"用户把话说在了别的帖子下"时才需要，正常使用时不必知道它存在。
 *
 * 所有函数纯逻辑、零 I/O；状态由 bridge 的 state.json 持有（见 state.ts）。
 */
import {
  isTicketActiveStatus,
  normalizeTicketId,
  parseExplicitTicketTag,
  type SuperAgentTicketStatus,
} from '../../../../core/superagent/model.js';

/** 频道工单：Ticket 号 ↔ 频道/帖子坐标。 */
export interface WecomTopicTicket {
  /** `T-1`、`T-2`…（与 core superagent 同一命名，便于将来的 CLI 互通）。 */
  ticketId: string;
  topicId: string;
  postId: string;
  title: string;
  status: SuperAgentTicketStatus;
  /** 触发这条工单的人，用于「谁在跟这个任务」。 */
  ownerUserId?: string;
  /** 外部来源帖（转发/回复触发时，工单帖可能另有其帖）。 */
  sourcePostId?: string;
  createdAt: number;
  updatedAt: number;
  lastRoutedAt: number;
  /** 最近一轮的结果摘要，注入 Router 上下文用。 */
  summary?: string;
  /**
   * 模型用 --topic-post 建帖后待受理的 Worker 任务。随 ticket 一起持久化：
   * 若发帖/落盘后、fire-and-forget 受理前进程崩溃，重启时据此幂等补受理。
   * Worker 任务在 admitTask 落盘后清除。
   */
  pendingWorker?: { brief: string; ownerUserId: string };
}

// 配置的类型与归一化属于 config 层（config/config.ts 解析连接配置时要用，
// 而 config 不能依赖 gateway）；这里再导出，供网关内部沿用原来的引用。
export {
  normalizeWecomTopicAgentConfig,
  WECOM_TOPIC_AGENT_LIMITS,
  type WecomTopicAgentConfig,
} from '../../config/topic-agent-config.js';
import { WECOM_TOPIC_AGENT_LIMITS, type WecomTopicAgentConfig } from '../../config/topic-agent-config.js';

export type WecomTopicRouteReason =
  | 'explicit_tag'
  | 'reply_to_post'
  | 'subscribed_topic'
  | 'sticky_single_active';

export type WecomTopicRouteDecision =
  | { kind: 'disabled' }
  | { kind: 'bypass_command' }
  | { kind: 'not_entry' }
  | { kind: 'passthrough'; reason: WecomTopicRouteReason; ticket: WecomTopicTicket; strippedText: string }
  | { kind: 'router_eval'; activeTickets: WecomTopicTicket[] };

export interface WecomTopicRouteInput {
  config: WecomTopicAgentConfig | undefined;
  /** 消息所在的频道。 */
  topicId: string;
  /** 消息所在的帖子；私聊/群里没有。 */
  postId?: string;
  /** 该消息是对哪条帖子的回复（`topic_reply_event` 的 `post_id`）。 */
  replyToPostId?: string;
  text: string;
  /** 是否是斜杠命令（命令永不进入路由）。 */
  isCommand: boolean;
  /** 这条消息是否已经是路由产物（防重入）。 */
  isRouterSynthetic?: boolean;
  /** 发送人 userId：F4 粘性只粘同一人的连续新帖，不跨用户。 */
  senderUserId?: string;
  tickets: readonly WecomTopicTicket[];
  now?: number;
}

function activeTicketsOf(tickets: readonly WecomTopicTicket[], limit: number): WecomTopicTicket[] {
  return tickets
    .filter(ticket => isTicketActiveStatus(ticket.status))
    .sort((a, b) => b.lastRoutedAt - a.lastRoutedAt)
    .slice(0, limit);
}

/**
 * 去掉正文开头的转义反斜杠。
 *
 * 企微客户端会把用户输入的 `#` 转义成 `\#`（markdown 式的自我保护），
 * 而 core 的 `parseExplicitTicketTag` 要求 `#` 在第 0 位，否则一律不认。
 * 这里只在"反斜杠后面确实跟着标签起始符"时才剥，正文里的转义不动。
 */
export function unescapeTagStart(text: string): string {
  const match = /^(\s*)\\+([\s\S]*)$/.exec(text);
  if (!match) return text;
  return /^(?:#|\[|[tT]-)/.test(match[2]) ? `${match[1]}${match[2]}` : text;
}

/**
 * 决定一条频道消息走哪条路径。与 core 的 superagent router 同构：
 * 先确定性命中（F1/F2/F3/F4），都不中才交给 Router 语义裁决。
 */
export function decideWecomTopicRoute(input: WecomTopicRouteInput): WecomTopicRouteDecision {
  const { config } = input;
  if (config?.enabled !== true) return { kind: 'disabled' };
  if (input.isRouterSynthetic) return { kind: 'not_entry' };
  if (input.isCommand) return { kind: 'bypass_command' };

  const entry = config.entryTopicIds;
  if (entry && entry.length > 0 && !entry.includes(input.topicId)) return { kind: 'not_entry' };

  const text = unescapeTagStart(input.text);

  const byPost = (postId: string | undefined): WecomTopicTicket | undefined => (
    postId ? input.tickets.find(ticket => ticket.postId === postId) : undefined
  );

  // F1：显式工单标签 `#T-3 ...`。这是**跨帖改派**的唯一入口 —— 频道里回复
  // 永远归属它所在的那条帖子，没有"把这条回给别的帖"的 UI 动作；用户说错了
  // 地方时，只能靠标签把消息指走。所以它必须排在 F2/F3 之前：否则一句发在
  // T-3 帖里的 `#T-1 继续查` 会先被 subscribed_topic 截走。
  // 日常不用它：正常回复就是直通，标签只是例外处理。
  const tagged = parseExplicitTicketTag(text);
  if (tagged) {
    const ticket = input.tickets.find(item => item.ticketId === tagged.ticketId);
    if (ticket && isTicketActiveStatus(ticket.status)) {
      return { kind: 'passthrough', reason: 'explicit_tag', ticket, strippedText: tagged.strippedText };
    }
  }

  // F2：回复某条工单帖 → 强归属直通（比飞书的引用锚点更确定）。
  const replied = byPost(input.replyToPostId);
  if (replied && isTicketActiveStatus(replied.status)) {
    return { kind: 'passthrough', reason: 'reply_to_post', ticket: replied, strippedText: text.trim() };
  }

  // F3：消息就发在工单帖里（帖子本身就是容器）。
  const samePost = byPost(input.postId);
  if (samePost && isTicketActiveStatus(samePost.status)) {
    return { kind: 'passthrough', reason: 'subscribed_topic', ticket: samePost, strippedText: text.trim() };
  }

  const activeTickets = activeTicketsOf(input.tickets, config.maxInlineTickets ?? WECOM_TOPIC_AGENT_LIMITS.maxInlineTickets);

  // F4：粘性单活跃工单（默认关闭）。只粘【同一发送人】的连续新帖：频道帖子
  // 是多人共享容器，别人在既有工单帖下回复由 F2/F3 跨用户直通；但一条全新
  // 帖子若被粘到另一个人的唯一活跃工单，会把独立任务错误并入他人会话。
  // 缺 owner/sender 无法证明同一人时 fail-closed，交 Router 裁决。
  const stickyMs = config.stickySingleActiveWindowMs ?? 0;
  if (stickyMs > 0) {
    const candidates = activeTicketsOf(input.tickets, 2);
    if (candidates.length === 1) {
      const only = candidates[0];
      const sameOwner = !!only.ownerUserId
        && !!input.senderUserId
        && only.ownerUserId === input.senderUserId;
      const now = input.now ?? Date.now();
      if (sameOwner && now - only.lastRoutedAt <= stickyMs) {
        return { kind: 'passthrough', reason: 'sticky_single_active', ticket: only, strippedText: text.trim() };
      }
    }
  }

  return { kind: 'router_eval', activeTickets };
}

/**
 * 转义所有会破坏可信 `<botmux_topic_*>` 块结构的字符。标题/摘要来自帖子正文与
 * 轮次文本（用户可控），只去换行和竖线不够：一个 `</botmux_topic_worker>` 就能
 * 提前闭合可信块、把后文提升进 instruction。`<`/`>` 实体化后无法生成额外开闭
 * 标签（模型仍可读），换行/竖线用于表格与单行展示。
 */
function escapeInline(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[\r\n|]+/g, ' ')
    .trim();
}

export function clipTitle(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= WECOM_TOPIC_AGENT_LIMITS.maxTitleChars) return clean;
  return `${clean.slice(0, WECOM_TOPIC_AGENT_LIMITS.maxTitleChars - 1)}…`;
}

/** 渲染注入给入口频道的 Router 上下文块。 */
export function renderWecomTopicRouterBlock(input: {
  activeTickets: readonly WecomTopicTicket[];
  config: WecomTopicAgentConfig;
  topicId: string;
}): string {
  const { activeTickets, config, topicId } = input;
  const lines = [
    '<botmux_topic_router>',
    '你是这个企业微信频道的路由中枢。频道里一条帖子就是一个任务（独立会话），回复某条帖子就是继续那个任务。',
    '',
    '路由原则：',
    '1. 属于已有工单的追问 → 直接在**那条帖子下面回复**，不要新开帖子。',
    '2. 新的独立任务 → 用 `botmux send --topic-post --title "<短标题>" --content-file <文件>`（或把正文用 heredoc 传入）在频道里新开一条帖子；命令会输出新帖 ID，它已自动登记为工单。',
    '3. 转交前先补全上下文：用户的「那个报错」「按上面说的」要展开成明确对象 + 背景约束 + 验收标准，让接手的人不用猜。',
    '4. 极轻量的问答直接答，不要建单。',
    '5. 路由完成后用一句话告诉用户已建哪个工单（`T-N`），之后他在帖子下回复就能继续。',
  ];
  if (config.workerTopicId && config.workerTopicId !== topicId) {
    lines.push('', `子任务帖子统一发到频道：${config.workerTopicId}（当前入口：${topicId}）。`);
  }
  if (config.routerPrompt) lines.push('', '用户附加路由规则：', config.routerPrompt);
  lines.push('');
  if (activeTickets.length === 0) {
    lines.push('当前活跃工单：（暂无）');
  } else {
    lines.push(`当前活跃工单（共 ${activeTickets.length} 条，按最近活跃排序）：`);
    lines.push('| 工单 | 状态 | 标题 | 帖子 | 最近摘要 |');
    lines.push('|---|---|---|---|---|');
    for (const ticket of activeTickets) {
      const summary = ticket.summary
        ? escapeInline(ticket.summary).slice(0, WECOM_TOPIC_AGENT_LIMITS.maxSummaryChars)
        : '-';
      lines.push(`| ${ticket.ticketId} | ${ticket.status} | ${escapeInline(clipTitle(ticket.title))} | ${ticket.postId} | ${summary} |`);
    }
  }
  lines.push('</botmux_topic_router>');
  return lines.join('\n');
}

/** 渲染注入给工单会话的 Worker 协议块。 */
export function renderWecomTopicWorkerBlock(ticket: WecomTopicTicket): string {
  return [
    '<botmux_topic_worker>',
    `这条帖子是工单 **${ticket.ticketId}**（标题：${escapeInline(clipTitle(ticket.title))}，频道：${ticket.topicId}）。`,
    '- 阶段进展或最终结论直接用 `botmux send` 回复到本帖子。',
    '- 若收到的消息明显不属于本工单，回复一句说明并把原消息交回入口频道，由路由中枢重新分配；不要硬做。',
    '</botmux_topic_worker>',
  ].join('\n');
}

/** 直通投递进工单帖的消息包装。 */
export function formatWecomTopicPassthroughPrompt(input: {
  ticket: WecomTopicTicket;
  reason: WecomTopicRouteReason;
  senderUserId?: string;
  sourceTopicId: string;
  sourceMessageId: string;
  text: string;
}): string {
  const reasonLabel: Record<WecomTopicRouteReason, string> = {
    explicit_tag: '显式工单标签直通',
    reply_to_post: '回复工单帖直通',
    subscribed_topic: '工单帖内直通',
    sticky_single_active: '单活跃工单粘性直通',
  };
  return [
    `[Super-Agent 直通消息 | 工单 ${input.ticket.ticketId} | 路径：${reasonLabel[input.reason]}]`,
    `发送人：${input.senderUserId ?? '用户'} | 来源频道：${input.sourceTopicId} | 事件：${input.sourceMessageId}`,
    '',
    input.text,
    '',
    '注意：该消息为程序直通，请结合本工单已有上下文直接承接；仍需用户拍板时再简短确认，不要盲猜。',
  ].join('\n');
}

/** 从一段文本里推断工单标题：取第一行，截断。 */
export function inferTicketTitle(text: string): string {
  const line = text.split('\n').map(item => item.trim()).find(item => item.length > 0) ?? '';
  // 标题不带 `#T-N` 前缀（含客户端转义后的 `\#T-N`）：那是投递指令，不是任务名。
  const unescaped = unescapeTagStart(line);
  const stripped = parseExplicitTicketTag(unescaped)?.strippedText ?? unescaped;
  return clipTitle(stripped) || '未命名工单';
}

/** 把任意输入归一成合法工单号；非法返回 null。 */
export function toTicketId(raw: unknown): string | null {
  return normalizeTicketId(raw);
}
