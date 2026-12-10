/**
 * Dashboard Super-Agent HTTP API（`/api/superagent/*`）。
 *
 * 面向 Dashboard `#/superagent` 总览与管理页：
 *   - `GET    /api/superagent/overview?appId=&includeClosed=1&eventLimit=40`
 *   - `POST   /api/superagent/tickets/:appId/:ticketId/close`
 *   - `POST   /api/superagent/tickets/:appId/:ticketId/reopen`
 *   - `POST   /api/superagent/tickets/:appId/:ticketId/subscriptions`
 *   - `DELETE /api/superagent/tickets/:appId/:ticketId/subscriptions`
 *
 * 权限：仅 `canManageHost === true`（管理员/Owner）可访问；未创建 `superagent.sqlite` 时
 * 只读接口返回空态，不因浏览页面产生磁盘落盘。
 */
import { existsSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  isSuperAgentSubscriptionKind,
  isTicketActiveStatus,
  isValidAppId,
  normalizeTicketId,
  type SuperAgentConfig,
  type SuperAgentRoutingEvent,
  type SuperAgentSubscription,
  type SuperAgentTicket,
} from '../core/superagent/model.js';
import { SuperAgentStore, superAgentDbPath } from '../core/superagent/store.js';
import type { SuperAgentExternalInboundPayload } from '../core/superagent/service.js';
import { chatAppLink, threadAppLink, type Brand } from '../im/lark/lark-hosts.js';

export interface SuperAgentBotSummary {
  larkAppId: string;
  botName: string;
  online: boolean;
  brand: Brand;
  superAgent: SuperAgentConfig | null;
}

export interface SuperAgentDashboardTicket extends SuperAgentTicket {
  subscriptions: SuperAgentSubscription[];
  jumpUrl?: string;
}

export interface SuperAgentOverviewResponse {
  ok: true;
  bots: SuperAgentBotSummary[];
  selectedAppId: string | null;
  tickets: SuperAgentDashboardTicket[];
  events: SuperAgentRoutingEvent[];
  stats: {
    activeTickets: number;
    totalTickets: number;
    activeSubscriptions: number;
    fastPathEvents: number;
    handbackEvents: number;
    failedEvents: number;
  };
}

export interface SuperAgentApiDeps {
  canManageHost: boolean;
  dataDir: string;
  bots: () => SuperAgentBotSummary[];
  readJsonBody: (req: IncomingMessage, maxBytes?: number) => Promise<unknown>;
  /** 可选：为缺少 sourcePreview 的历史路由事件从飞书回补可读消息摘要。 */
  resolveMessagePreview?: (appId: string, chatId: string, messageId: string) => Promise<string | undefined>;
  /** 可选：将通用外部渠道入站请求转发给目标 Router Bot daemon。 */
  forwardExternalInbound?: (
    appId: string,
    payload: SuperAgentExternalInboundPayload,
  ) => Promise<{ ok: boolean; status: number; body: Record<string, unknown> }>;
}

const PREFIX = '/api/superagent';
const MAX_BODY_BYTES = 64 * 1024;

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

/** 安全解码路径段：畸形百分号编码返回 null（由调用方回 400，而不是让 URIError 变 500）。 */
function safeDecodePathSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function buildJumpUrl(ticket: SuperAgentTicket, brand: Brand): string | undefined {
  if (!ticket.workerChatId) return undefined;
  if (ticket.workerThreadId) return threadAppLink(ticket.workerChatId, ticket.workerThreadId, brand);
  if (ticket.workerChatId !== ticket.originChatId) return chatAppLink(ticket.workerChatId, brand);
  return undefined;
}

function withStore<T>(dataDir: string, fn: (store: SuperAgentStore) => T): T {
  const store = new SuperAgentStore(superAgentDbPath(dataDir));
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

export async function handleSuperAgentApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: SuperAgentApiDeps,
): Promise<boolean> {
  if (url.pathname !== PREFIX && !url.pathname.startsWith(`${PREFIX}/`)) return false;
  if (!deps.canManageHost) {
    json(res, 403, { ok: false, error: 'forbidden' });
    return true;
  }

  const method = req.method ?? 'GET';

  if (method === 'GET' && url.pathname === `${PREFIX}/overview`) {
    const bots = deps.bots();
    const requestedAppId = url.searchParams.get('appId')?.trim() || '';
    const includeClosed = url.searchParams.get('includeClosed') !== '0';
    const rawLimit = Number(url.searchParams.get('eventLimit') ?? '40');
    const eventLimit = Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 100 ? rawLimit : 40;

    const selectedBot =
      (requestedAppId ? bots.find(b => b.larkAppId === requestedAppId) : undefined)
      ?? bots.find(b => b.superAgent?.enabled === true)
      ?? bots[0];
    const selectedAppId = selectedBot?.larkAppId ?? (requestedAppId && isValidAppId(requestedAppId) ? requestedAppId : null);
    const brand: Brand = selectedBot?.brand ?? 'feishu';

    const dbFile = superAgentDbPath(deps.dataDir);
    if (!selectedAppId || !existsSync(dbFile)) {
      const empty: SuperAgentOverviewResponse = {
        ok: true,
        bots,
        selectedAppId,
        tickets: [],
        events: [],
        stats: {
          activeTickets: 0,
          totalTickets: 0,
          activeSubscriptions: 0,
          fastPathEvents: 0,
          handbackEvents: 0,
          failedEvents: 0,
        },
      };
      json(res, 200, empty);
      return true;
    }

    try {
      const payload = withStore(deps.dataDir, store => {
        const allTickets = store.listTickets(selectedAppId, { activeOnly: false, limit: 200 });
        const visibleTickets = includeClosed ? allTickets : allTickets.filter(t => isTicketActiveStatus(t.status));
        let activeSubscriptions = 0;
        const enriched: SuperAgentDashboardTicket[] = visibleTickets.map(ticket => {
          const subscriptions = store.listSubscriptionsForTicket(selectedAppId, ticket.ticketId);
          const jumpUrl = buildJumpUrl(ticket, brand);
          return {
            ...ticket,
            subscriptions,
            ...(jumpUrl ? { jumpUrl } : {}),
          };
        });
        for (const t of allTickets) {
          if (!isTicketActiveStatus(t.status)) continue;
          activeSubscriptions += store.listSubscriptionsForTicket(selectedAppId, t.ticketId, { activeOnly: true }).length;
        }
        const events = store.listRecentRoutingEvents(selectedAppId, { limit: eventLimit });
        const fastPathEvents = events.filter(e => e.path.startsWith('passthrough_')).length;
        const handbackEvents = events.filter(e => e.status === 'handback' || e.handbackCount > 0).length;
        const failedEvents = events.filter(e => e.status === 'failed').length;
        return {
          ok: true as const,
          bots,
          selectedAppId,
          tickets: enriched,
          events,
          stats: {
            activeTickets: allTickets.filter(t => isTicketActiveStatus(t.status)).length,
            totalTickets: allTickets.length,
            activeSubscriptions,
            fastPathEvents,
            handbackEvents,
            failedEvents,
          },
        };
      });

      if (deps.resolveMessagePreview && payload.events.length > 0) {
        const missing = payload.events
          .filter(ev => !ev.sourcePreview && ev.sourceChatId && ev.sourceMessageId.startsWith('om_'))
          .slice(0, 15);
        if (missing.length > 0) {
          const resolver = deps.resolveMessagePreview;
          const deadline = Date.now() + 2500;
          const resolvedPairs: Array<{ messageId: string; preview: string }> = [];
          let cursor = 0;
          const workers = Math.min(4, missing.length);
          await Promise.all(Array.from({ length: workers }, async () => {
            while (cursor < missing.length && Date.now() < deadline) {
              const ev = missing[cursor++]!;
              try {
                const preview = await resolver(selectedAppId, ev.sourceChatId, ev.sourceMessageId);
                if (preview && preview.trim()) {
                  ev.sourcePreview = preview.trim();
                  resolvedPairs.push({ messageId: ev.sourceMessageId, preview: ev.sourcePreview });
                }
              } catch {
                // Best-effort backfill; never fail the overview endpoint.
              }
            }
          }));
          if (resolvedPairs.length > 0) {
            try {
              withStore(deps.dataDir, store => {
                for (const item of resolvedPairs) {
                  store.setRoutingEventPreview(selectedAppId, item.messageId, item.preview);
                }
              });
            } catch {
              // Ignore backfill persistence errors; in-memory response already carries the previews.
            }
          }
        }
      }

      json(res, 200, payload);
    } catch (error) {
      json(res, 500, { ok: false, error: 'superagent_overview_failed', message: error instanceof Error ? error.message : String(error) });
    }
    return true;
  }

  // POST /api/superagent/tickets/:appId/:ticketId/close|reopen
  const ticketActionMatch = /^\/api\/superagent\/tickets\/([^/]+)\/([^/]+)\/(close|reopen)$/.exec(url.pathname);
  if (method === 'POST' && ticketActionMatch) {
    const appId = safeDecodePathSegment(ticketActionMatch[1]!);
    const rawTicketId = safeDecodePathSegment(ticketActionMatch[2]!);
    const ticketId = rawTicketId ? normalizeTicketId(rawTicketId) : null;
    const action = ticketActionMatch[3];
    if (!appId || !isValidAppId(appId) || !ticketId) {
      json(res, 400, { ok: false, error: 'invalid_ticket_target' });
      return true;
    }
    const rawBody = await deps.readJsonBody(req, MAX_BODY_BYTES).catch(() => undefined);
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      json(res, 400, { ok: false, error: 'invalid_close_request' });
      return true;
    }
    const body = rawBody as Record<string, unknown>;
    if (body.status !== undefined && body.status !== 'done' && body.status !== 'closed') {
      json(res, 400, { ok: false, error: 'invalid_ticket_status' });
      return true;
    }
    try {
      const updated = withStore(deps.dataDir, store => {
        if (action === 'reopen') {
          return store.updateTicket(appId, ticketId, { status: 'running', now: Date.now() });
        }
        const ts = Date.now();
        const nextStatus = body.status === 'done' ? 'done' : 'closed';
        const summary = typeof body.summary === 'string' && body.summary.trim() ? body.summary.trim() : undefined;
        const result = store.updateTicket(appId, ticketId, {
          status: nextStatus,
          ...(summary ? { summary } : {}),
          now: ts,
        });
        if (result && nextStatus === 'closed') {
          store.failPendingExternalTurnsForTicket(appId, ticketId, 'ticket_closed', ts);
        }
        return result;
      });
      if (!updated) {
        json(res, 404, { ok: false, error: 'ticket_not_found' });
        return true;
      }
      json(res, 200, { ok: true, ticket: updated });
    } catch (error) {
      json(res, 500, { ok: false, error: 'ticket_update_failed', message: error instanceof Error ? error.message : String(error) });
    }
    return true;
  }

  // POST|DELETE /api/superagent/tickets/:appId/:ticketId/subscriptions
  const subMatch = /^\/api\/superagent\/tickets\/([^/]+)\/([^/]+)\/subscriptions$/.exec(url.pathname);
  if ((method === 'POST' || method === 'DELETE') && subMatch) {
    const appId = safeDecodePathSegment(subMatch[1]!);
    const rawTicketId = safeDecodePathSegment(subMatch[2]!);
    const ticketId = rawTicketId ? normalizeTicketId(rawTicketId) : null;
    if (!appId || !isValidAppId(appId) || !ticketId) {
      json(res, 400, { ok: false, error: 'invalid_ticket_target' });
      return true;
    }
    const rawBody = await deps.readJsonBody(req, MAX_BODY_BYTES).catch(() => undefined);
    const body = rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) ? (rawBody as Record<string, unknown>) : undefined;
    if (!body || !isSuperAgentSubscriptionKind(body.kind)) {
      json(res, 400, { ok: false, error: 'invalid_subscription_kind' });
      return true;
    }
    const kind = body.kind;
    const chatId = typeof body.chatId === 'string' ? body.chatId.trim() : '';
    const refId = typeof body.refId === 'string' ? body.refId.trim() : '';
    if (!chatId || !refId) {
      json(res, 400, { ok: false, error: 'missing_chat_or_ref' });
      return true;
    }
    try {
      if (method === 'POST') {
        const sub = withStore(deps.dataDir, store => store.subscribe(appId, ticketId, kind, chatId, refId));
        json(res, 200, { ok: true, subscription: sub });
      } else {
        const removed = withStore(deps.dataDir, store => store.unsubscribe(appId, ticketId, kind, chatId, refId));
        json(res, 200, { ok: true, removed });
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const status = msg.includes('not found') ? 404 : 500;
      json(res, status, { ok: false, error: status === 404 ? 'ticket_not_found' : 'subscription_mutation_failed', message: msg });
    }
    return true;
  }

  // POST /api/superagent/external/inbound（通用外部渠道入站，渠道无关）
  if (method === 'POST' && url.pathname === `${PREFIX}/external/inbound`) {
    const rawBody = await deps.readJsonBody(req, MAX_BODY_BYTES).catch(() => undefined);
    const body = rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) ? (rawBody as Record<string, unknown>) : undefined;
    const appId = typeof body?.appId === 'string' ? body.appId.trim() : '';
    const externalChatId = typeof body?.externalChatId === 'string' ? body.externalChatId.trim() : '';
    const externalThreadId = typeof body?.externalThreadId === 'string' ? body.externalThreadId.trim() : '';
    const text = typeof body?.text === 'string' ? body.text : '';
    if (!isValidAppId(appId) || !externalChatId || !externalThreadId) {
      json(res, 400, { ok: false, error: 'invalid_external_inbound_request' });
      return true;
    }
    if (!deps.forwardExternalInbound) {
      json(res, 503, { ok: false, error: 'external_inbound_unavailable' });
      return true;
    }
    const payload: SuperAgentExternalInboundPayload = {
      externalChatId,
      externalThreadId,
      text,
      ...(typeof body?.requestId === 'string' && body.requestId.trim() ? { requestId: body.requestId.trim() } : {}),
      ...(typeof body?.externalMessageId === 'string' && body.externalMessageId.trim() ? { externalMessageId: body.externalMessageId.trim() } : {}),
      ...(typeof body?.senderName === 'string' && body.senderName.trim() ? { senderName: body.senderName.trim() } : {}),
      ...(typeof body?.senderId === 'string' && body.senderId.trim() ? { senderId: body.senderId.trim() } : {}),
      ...(typeof body?.isOwner === 'boolean' ? { isOwner: body.isOwner } : {}),
      ...(typeof body?.attachmentsBlock === 'string' && body.attachmentsBlock.trim() ? { attachmentsBlock: body.attachmentsBlock } : {}),
    };
    try {
      const forwarded = await deps.forwardExternalInbound(appId, payload);
      json(res, forwarded.status || (forwarded.ok ? 200 : 502), forwarded.body);
    } catch (error) {
      json(res, 502, { ok: false, error: 'external_inbound_forward_failed', message: error instanceof Error ? error.message : String(error) });
    }
    return true;
  }

  // GET /api/superagent/external/turns/:requestId（查询通用外部渠道请求状态与最终回复）
  const extTurnMatch = /^\/api\/superagent\/external\/turns\/([^/]+)$/.exec(url.pathname);
  if (method === 'GET' && extTurnMatch) {
    const decodedRequestId = safeDecodePathSegment(extTurnMatch[1]!);
    const requestId = decodedRequestId?.trim() ?? '';
    if (!requestId) {
      json(res, 400, { ok: false, error: 'invalid_request_id' });
      return true;
    }
    const dbFile = superAgentDbPath(deps.dataDir);
    if (!existsSync(dbFile)) {
      json(res, 404, { ok: false, error: 'external_turn_not_found' });
      return true;
    }
    try {
      const bots = deps.bots();
      const requestedAppId = url.searchParams.get('appId')?.trim() || '';
      if (requestedAppId && !isValidAppId(requestedAppId)) {
        json(res, 400, { ok: false, error: 'invalid_app_id' });
        return true;
      }
      const result = withStore(deps.dataDir, store => {
        store.expireStaleExternalTurns(Date.now());
        const candidates = requestedAppId ? [] : store.findExternalTurnsByRequestId(requestId);
        if (!requestedAppId && candidates.length > 1) return { ambiguous: true as const };
        const turn = requestedAppId
          ? store.getExternalTurn(requestedAppId, requestId)
          : candidates[0];
        if (!turn) return null;
        let jumpUrl: string | undefined;
        if (turn.ticketId) {
          const ticket = store.getTicket(turn.routerAppId, turn.ticketId);
          if (ticket) {
            const bot = bots.find(b => b.larkAppId === turn.routerAppId);
            jumpUrl = buildJumpUrl(ticket, bot?.brand ?? 'feishu');
          }
        }
        return { ...turn, ...(jumpUrl ? { jumpUrl } : {}) };
      });
      if (result && 'ambiguous' in result) {
        json(res, 409, { ok: false, error: 'ambiguous_external_request', message: '多个 Router 存在相同 requestId，请附加 appId 查询。' });
        return true;
      }
      if (!result) {
        json(res, 404, { ok: false, error: 'external_turn_not_found' });
        return true;
      }
      json(res, 200, { ok: true, turn: result });
    } catch (error) {
      json(res, 500, { ok: false, error: 'external_turn_query_failed', message: error instanceof Error ? error.message : String(error) });
    }
    return true;
  }

  json(res, 404, { ok: false, error: 'not_found' });
  return true;
}
