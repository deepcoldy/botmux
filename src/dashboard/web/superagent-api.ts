/**
 * Dashboard 前端 Super-Agent API 客户端（`/api/superagent/*`）。
 */
import type {
  SuperAgentDashboardTicket,
  SuperAgentOverviewResponse,
} from '../superagent-api.js';
import type {
  SuperAgentSubscription,
  SuperAgentSubscriptionKind,
  SuperAgentTicket,
} from '../../core/superagent/model.js';

export type { SuperAgentDashboardTicket, SuperAgentOverviewResponse };

async function readJson<T>(resp: Response): Promise<T> {
  const body = await resp.json().catch(() => ({})) as Record<string, unknown>;
  if (!resp.ok || body.ok === false) {
    throw new Error(String(body.message ?? body.error ?? `HTTP ${resp.status}`));
  }
  return body as T;
}

export async function fetchSuperAgentOverview(opts?: {
  appId?: string;
  includeClosed?: boolean;
  eventLimit?: number;
}): Promise<SuperAgentOverviewResponse> {
  const params = new URLSearchParams();
  if (opts?.appId) params.set('appId', opts.appId);
  if (opts?.includeClosed === false) params.set('includeClosed', '0');
  if (opts?.eventLimit) params.set('eventLimit', String(opts.eventLimit));
  const qs = params.toString();
  const resp = await fetch(`/api/superagent/overview${qs ? `?${qs}` : ''}`, { cache: 'no-store' });
  return readJson<SuperAgentOverviewResponse>(resp);
}

export async function closeSuperAgentTicket(
  appId: string,
  ticketId: string,
  opts?: { status?: 'done' | 'closed'; summary?: string },
): Promise<{ ok: true; ticket: SuperAgentTicket }> {
  const resp = await fetch(
    `/api/superagent/tickets/${encodeURIComponent(appId)}/${encodeURIComponent(ticketId)}/close`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(opts ?? {}),
    },
  );
  return readJson(resp);
}

export async function reopenSuperAgentTicket(
  appId: string,
  ticketId: string,
): Promise<{ ok: true; ticket: SuperAgentTicket }> {
  const resp = await fetch(
    `/api/superagent/tickets/${encodeURIComponent(appId)}/${encodeURIComponent(ticketId)}/reopen`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    },
  );
  return readJson(resp);
}

export async function addSuperAgentSubscription(
  appId: string,
  ticketId: string,
  input: { kind: SuperAgentSubscriptionKind; chatId: string; refId: string },
): Promise<{ ok: true; subscription: SuperAgentSubscription }> {
  const resp = await fetch(
    `/api/superagent/tickets/${encodeURIComponent(appId)}/${encodeURIComponent(ticketId)}/subscriptions`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    },
  );
  return readJson(resp);
}

export async function removeSuperAgentSubscription(
  appId: string,
  ticketId: string,
  input: { kind: SuperAgentSubscriptionKind; chatId: string; refId: string },
): Promise<{ ok: true; removed: boolean }> {
  const resp = await fetch(
    `/api/superagent/tickets/${encodeURIComponent(appId)}/${encodeURIComponent(ticketId)}/subscriptions`,
    {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    },
  );
  return readJson(resp);
}
