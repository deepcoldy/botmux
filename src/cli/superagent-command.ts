/**
 * `botmux superagent` CLI 参数解析与人类可读输出（纯函数，无 I/O）。
 */
import { larkDocumentId } from '../core/lark-document-command.js';
import {
  isSuperAgentSubscriptionKind,
  type SuperAgentCliAction,
  type SuperAgentCliRequest,
  type SuperAgentDiscoverableSession,
  type SuperAgentRoutingEvent,
  type SuperAgentSubscription,
  type SuperAgentTicket,
} from '../core/superagent/model.js';

export const SUPERAGENT_CLI_USAGE = `用法:
  botmux superagent route --new --title "<短标题>" --brief "<任务目标>" [--origin-chat <oc_...>] [--new-group [--group-name "<群名>"] [--group-mode group|topic]] [--worker-app <cli_...>] [--chat <oc_...>] [--repo <dir>] [--owner-edit-doc <docId>] [--external-chat <id> --external-ref <id> --external-request <id>]
  botmux superagent route --adopt-session <sessionId> [--worker-app <cli_...>] [--title "<短标题>"] --brief "<排查背景与任务>" [--origin-chat <oc_...>] [--owner-edit-doc <docId>] [--external-chat <id> --external-ref <id> --external-request <id>]
  botmux superagent route --ticket <T-N> --message "<追问内容>" [--origin-chat <oc_...>] [--owner-edit-doc <docId>] [--external-chat <id> --external-ref <id> --external-request <id>]
  （--owner-edit-doc 仅在 Owner 当前回合明确授权编辑该文档时使用；支持文档 token 或 /docx/ 链接，/wiki/ 链接需先解析为底层 docx token；只签发给允许的 Worker，用于 docs +update 局部编辑，不扩大飞书 scope。）
  botmux superagent sessions [--query "<关键词>"] [--worker-app <cli_...>] [--all] [--limit <N>]
  botmux superagent relay [--ticket <T-N>] [--status in_progress|blocked|completed|failed] "<回传正文>"
  botmux superagent handback [--ticket <T-N>] --reason "<退回原因>" --message "<原用户消息>" [--source-message-id <om_...>] [--unsubscribe]
  botmux superagent external-reply --request <requestId> "<回复正文>"
  botmux superagent subscribe --ticket <T-N> --kind thread|anchor_msg|external --ref <id> [--chat <oc_...>]
  botmux superagent unsubscribe --ticket <T-N> --kind thread|anchor_msg|external --ref <id> [--chat <oc_...>]
  botmux superagent list [--all] [--limit <N>]
  botmux superagent show <T-N>
  botmux superagent close <T-N> [--done] [--summary "<收尾摘要>"]
  botmux superagent status
  botmux superagent guide

通用参数:
  --session-id <id>   显式指定当前会话 ID（会话内自动推断）
  --json              以 JSON 输出结果
  -h, --help          显示帮助`;

export interface ParsedSuperAgentCli {
  action: SuperAgentCliAction;
  json: boolean;
  sessionId?: string;
  request: SuperAgentCliRequest;
}

export type ParseSuperAgentArgsResult =
  | { ok: true; help: true }
  | { ok: true; help: false; parsed: ParsedSuperAgentCli }
  | { ok: false; error: string };

const ACTIONS = new Set<SuperAgentCliAction>([
  'route',
  'relay',
  'handback',
  'external-reply',
  'sessions',
  'subscribe',
  'unsubscribe',
  'list',
  'show',
  'close',
  'status',
  'guide',
]);

export function parseSuperAgentArgs(argv: readonly string[]): ParseSuperAgentArgsResult {
  if (argv.length === 0 || argv.includes('-h') || argv.includes('--help')) {
    return { ok: true, help: true };
  }
  const rawAction = argv[0] as SuperAgentCliAction;
  if (!ACTIONS.has(rawAction)) {
    return { ok: false, error: `未知子命令：${argv[0]}` };
  }

  let json = false;
  let sessionId: string | undefined;
  const req: SuperAgentCliRequest = { action: rawAction };
  const positional: string[] = [];

  const takeValue = (i: number, flag: string): { ok: true; val: string; next: number } | { ok: false; error: string } => {
    const val = argv[i + 1];
    if (val === undefined) return { ok: false, error: `${flag} 缺少参数值` };
    return { ok: true, val, next: i + 1 };
  };

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--session-id') {
      const r = takeValue(i, arg);
      if (!r.ok) return r;
      sessionId = r.val;
      i = r.next;
      continue;
    }
    if (arg === '--new') {
      req.isNew = true;
      continue;
    }
    if (arg === '--new-group') {
      req.createGroup = true;
      continue;
    }
    if (arg === '--group-name') {
      const r = takeValue(i, arg);
      if (!r.ok) return r;
      req.groupName = r.val;
      i = r.next;
      continue;
    }
    if (arg === '--group-mode') {
      const r = takeValue(i, arg);
      if (!r.ok) return r;
      if (r.val !== 'group' && r.val !== 'topic') {
        return { ok: false, error: `--group-mode 必须是 group | topic，收到：${r.val}` };
      }
      req.groupMode = r.val;
      i = r.next;
      continue;
    }
    if (arg === '--all') {
      req.all = true;
      continue;
    }
    if (arg === '--done') {
      req.status = 'done';
      continue;
    }
    if (arg === '--unsubscribe') {
      req.unsubscribe = true;
      continue;
    }
    if (arg === '--ticket' || arg === '-t') {
      const r = takeValue(i, arg);
      if (!r.ok) return r;
      req.ticketId = r.val;
      i = r.next;
      continue;
    }
    if (arg === '--title') {
      const r = takeValue(i, arg);
      if (!r.ok) return r;
      req.title = r.val;
      i = r.next;
      continue;
    }
    if (arg === '--brief') {
      const r = takeValue(i, arg);
      if (!r.ok) return r;
      req.brief = r.val;
      i = r.next;
      continue;
    }
    if (arg === '--message' || arg === '-m') {
      const r = takeValue(i, arg);
      if (!r.ok) return r;
      req.message = r.val;
      i = r.next;
      continue;
    }
    if (arg === '--worker-app' || arg === '--bot') {
      const r = takeValue(i, arg);
      if (!r.ok) return r;
      req.workerAppId = r.val;
      i = r.next;
      continue;
    }
    if (arg === '--adopt-session' || arg === '--adopt') {
      const r = takeValue(i, arg);
      if (!r.ok) return r;
      req.adoptSessionId = r.val;
      i = r.next;
      continue;
    }
    if (arg === '--query' || arg === '-q') {
      const r = takeValue(i, arg);
      if (!r.ok) return r;
      req.query = r.val;
      i = r.next;
      continue;
    }
    if (arg === '--chat') {
      const r = takeValue(i, arg);
      if (!r.ok) return r;
      if (rawAction === 'route') req.workerChatId = r.val;
      else req.chatId = r.val;
      i = r.next;
      continue;
    }
    if (arg === '--origin-chat') {
      const r = takeValue(i, arg);
      if (!r.ok) return r;
      req.originChatId = r.val;
      i = r.next;
      continue;
    }
    if (arg === '--external-chat') {
      const r = takeValue(i, arg);
      if (!r.ok) return r;
      req.externalChatId = r.val;
      i = r.next;
      continue;
    }
    if (arg === '--external-ref') {
      const r = takeValue(i, arg);
      if (!r.ok) return r;
      req.externalRefId = r.val;
      i = r.next;
      continue;
    }
    if (arg === '--external-request' || arg === '--request') {
      const r = takeValue(i, arg);
      if (!r.ok) return r;
      req.externalRequestId = r.val;
      i = r.next;
      continue;
    }
    if (arg === '--owner-edit-doc') {
      const r = takeValue(i, arg);
      if (!r.ok) return r;
      const docId = larkDocumentId(r.val);
      if (!docId) return { ok: false, error: `--owner-edit-doc 需要合法文档 token 或 /docx/ 链接（/wiki/ 链接请先解析为底层 docx token），收到：${r.val}` };
      req.ownerEditDocumentId = docId;
      i = r.next;
      continue;
    }
    if (arg === '--repo' || arg === '--cwd') {
      const r = takeValue(i, arg);
      if (!r.ok) return r;
      req.workingDir = r.val;
      i = r.next;
      continue;
    }
    if (arg === '--status') {
      const r = takeValue(i, arg);
      if (!r.ok) return r;
      req.status = r.val as SuperAgentCliRequest['status'];
      i = r.next;
      continue;
    }
    if (arg === '--summary') {
      const r = takeValue(i, arg);
      if (!r.ok) return r;
      req.summary = r.val;
      i = r.next;
      continue;
    }
    if (arg === '--reason') {
      const r = takeValue(i, arg);
      if (!r.ok) return r;
      req.reason = r.val;
      i = r.next;
      continue;
    }
    if (arg === '--source-message-id') {
      const r = takeValue(i, arg);
      if (!r.ok) return r;
      req.sourceMessageId = r.val;
      i = r.next;
      continue;
    }
    if (arg === '--kind') {
      const r = takeValue(i, arg);
      if (!r.ok) return r;
      if (!isSuperAgentSubscriptionKind(r.val)) {
        return { ok: false, error: `--kind 必须是 thread | anchor_msg | external，收到：${r.val}` };
      }
      req.kind = r.val;
      i = r.next;
      continue;
    }
    if (arg === '--ref') {
      const r = takeValue(i, arg);
      if (!r.ok) return r;
      req.refId = r.val;
      i = r.next;
      continue;
    }
    if (arg === '--limit') {
      const r = takeValue(i, arg);
      if (!r.ok) return r;
      const n = Number(r.val);
      if (!Number.isInteger(n) || n < 1 || n > 200) {
        return { ok: false, error: '--limit 必须是 1..200 的整数' };
      }
      req.limit = n;
      i = r.next;
      continue;
    }
    if (arg.startsWith('-')) {
      return { ok: false, error: `未知参数：${arg}` };
    }
    positional.push(arg);
  }

  if (req.ownerEditDocumentId && rawAction !== 'route') {
    return { ok: false, error: '--owner-edit-doc 仅用于 route' };
  }
  if ((rawAction === 'show' || rawAction === 'close') && !req.ticketId && positional[0]) {
    req.ticketId = positional[0];
  }
  if ((rawAction === 'relay' || rawAction === 'external-reply') && !req.message && positional.length > 0) {
    req.message = positional.join(' ');
  }
  if (rawAction === 'sessions' && !req.query && positional.length > 0) {
    req.query = positional.join(' ');
  }
  if (rawAction === 'route' && !req.message && !req.brief && positional.length > 0) {
    req.message = positional.join(' ');
  }

  return {
    ok: true,
    help: false,
    parsed: {
      action: rawAction,
      json,
      ...(sessionId ? { sessionId } : {}),
      request: req,
    },
  };
}

export function formatSuperAgentResult(action: SuperAgentCliAction, data: Record<string, unknown>): string {
  switch (action) {
    case 'guide':
      return String(data.guide ?? '');

    case 'status': {
      if (data.enabled !== true) return 'Super-Agent：未开启';
      const events = Array.isArray(data.recentEvents) ? (data.recentEvents as SuperAgentRoutingEvent[]) : [];
      const lines = [
        `Super-Agent：已开启`,
        `活跃工单：${String(data.activeTicketCount ?? 0)} / 总工单：${String(data.totalTicketCount ?? 0)}`,
      ];
      if (events.length > 0) {
        lines.push('最近路由事件：');
        for (const ev of events.slice(0, 5)) {
          lines.push(`  - [${ev.status}] ${ev.path} ${ev.ticketId ?? '-'} (${ev.sourceMessageId})`);
        }
      }
      return lines.join('\n');
    }

    case 'sessions': {
      const sessions = Array.isArray(data.sessions) ? (data.sessions as SuperAgentDiscoverableSession[]) : [];
      if (sessions.length === 0) return '未找到匹配的活跃会话。';
      return sessions
        .map(s => {
          const bot = s.botName ? `${s.botName}(${s.larkAppId})` : s.larkAppId;
          const chat = s.chatName ? `${s.chatName}(${s.chatId})` : s.chatId;
          const bound = s.boundTicketId ? ` [已绑 ${s.boundTicketId}]` : '';
          const cwd = s.workingDir ? ` · ${s.workingDir}` : '';
          return `${s.sessionId} [${s.status ?? 'active'}]${bound} ${s.title ?? '(无标题)'} | Bot: ${bot} | 群: ${chat}${cwd}`;
        })
        .join('\n');
    }

    case 'list': {
      const tickets = Array.isArray(data.tickets) ? (data.tickets as SuperAgentTicket[]) : [];
      if (tickets.length === 0) return '暂无工单。';
      return tickets
        .map(t => `${t.ticketId} [${t.status}] ${t.title} (${t.workerThreadRoot ?? '未绑定'})`)
        .join('\n');
    }

    case 'show': {
      const ticket = data.ticket as SuperAgentTicket | undefined;
      if (!ticket) return '未找到工单。';
      const subs = Array.isArray(data.subscriptions) ? (data.subscriptions as SuperAgentSubscription[]) : [];
      const lines = [
        `${ticket.ticketId} [${ticket.status}] ${ticket.title}`,
        `全局入口：${ticket.originChatId}${ticket.originRootMessageId ? ` / ${ticket.originRootMessageId}` : ''}`,
        `Worker：${ticket.workerAppId ?? 'self'} / ${ticket.workerChatId ?? '-'} / ${ticket.workerThreadRoot ?? '-'}`,
        ...(ticket.summary ? [`摘要：${ticket.summary}`] : []),
        `订阅（${subs.length} 条）：`,
        ...subs.map(s => `  - [${s.active ? 'active' : 'off'}] ${s.kind} ${s.chatId}:${s.refId}`),
      ];
      return lines.join('\n');
    }

    case 'route': {
      const ticket = data.ticket as SuperAgentTicket | undefined;
      const mode = data.mode === 'new'
        ? '新建并路由'
        : data.mode === 'adopt'
          ? (data.reusedTicket ? '复用已有桥接工单' : '中途桥接并路由')
          : '追投路由';
      const lines = [
        `✓ ${mode}成功：${ticket?.ticketId ?? '-'} · ${ticket?.title ?? ''}`,
        ...(data.createdGroup === true
          ? [`  新建跟进群：${String(data.groupName ?? ticket?.title ?? '')} (${ticket?.workerChatId ?? '-'})`]
          : []),
        ...(ticket?.workerThreadRoot
          ? [`  Worker Thread：${ticket.workerChatId}/${ticket.workerThreadRoot}`]
          : (ticket?.workerSessionId ? [`  Worker Session：${ticket.workerAppId ?? 'self'}/${ticket.workerSessionId}`] : [])),
        ...(data.receiptMessageId ? [`  全局回执锚点：${String(data.receiptMessageId)}`] : []),
        ...(data.warning ? [`  ⚠ ${String(data.warning)}`] : []),
      ];
      return lines.join('\n');
    }

    case 'relay': {
      const ticket = data.ticket as SuperAgentTicket | undefined;
      if (data.lateAfterClose === true) {
        return `✓ 工单 ${ticket?.ticketId ?? '-'} 已人工关闭，迟到回传仅保留历史记录（未注入 Router 完成事件，未发送卡片）`;
      }
      if (data.internalSyncPending === true) {
        return `✓ 已保留 ${ticket?.ticketId ?? '-'} 的内部完成事件，等待同步给全局 Router（来源会话只交付最终结果，未展示回传卡片）`;
      }
      if (data.internalCompletion === true) {
        return `✓ 已内部同步 ${ticket?.ticketId ?? '-'} 给全局 Router ${String(data.globalChatId ?? '-')}（来源会话只交付最终结果，未展示回传卡片，等待 Root 汇总）`;
      }
      return `✓ 已回传 ${ticket?.ticketId ?? '-'} 到全局入口 ${String(data.globalChatId ?? '-')}（消息 ${String(data.globalMessageId ?? '-')}${data.anchorSubscribed ? '，已登记引用直通锚点' : ''}）`;
    }

    case 'handback':
      return `✓ 已将消息 ${String(data.sourceMessageId ?? '-')} 从 ${String(data.ticketId ?? '-')} 退回全局 Router（第 ${String(data.handbackCount ?? 1)} 次）`;

    case 'subscribe': {
      const sub = data.subscription as SuperAgentSubscription | undefined;
      return `✓ 已订阅 ${sub?.ticketId ?? '-'} ← ${sub?.kind ?? ''} ${sub?.chatId ?? ''}:${sub?.refId ?? ''}`;
    }

    case 'unsubscribe':
      return data.removed ? '✓ 已取消订阅' : '未找到活跃订阅记录';

    case 'close': {
      const ticket = data.ticket as SuperAgentTicket | undefined;
      return `✓ 已更新工单 ${ticket?.ticketId ?? '-'} 状态为 ${ticket?.status ?? 'closed'}`;
    }

    default:
      return JSON.stringify(data, null, 2);
  }
}
