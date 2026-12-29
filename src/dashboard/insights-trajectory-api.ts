import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  getAgentsViewSessionTrajectory,
  getAgentsViewTrajectoryStatus,
  getAgentsViewUsageSummary,
  listAgentsViewTrajectorySessions,
  searchAgentsViewTrajectories,
  triggerAgentsViewNativeSync,
  type AgentsViewPathsOptions,
  type BotmuxSessionLookup,
} from '../services/insight/agentsview-reader.js';

export interface DashboardSessionRowLike {
  sessionId?: string;
  cliSessionId?: string;
  botName?: string;
  larkAppId?: string;
  cliId?: string;
  title?: string;
  status?: string;
}

export interface InsightsTrajectoryApiDeps {
  canManageHost: boolean;
  /** True only for the host owner (local cookie or platform machine owner), not invited co-managers. */
  isHostOwner?: boolean;
  /** Enforces Botmux one-time CSRF token for state-mutating POST routes (fail-closed). */
  enforceCsrf?: () => boolean;
  listSessions: () => DashboardSessionRowLike[];
  getSession?: (sessionId: string) => DashboardSessionRowLike | undefined;
  invalidateInsightsSummary?: () => void;
  agentsViewPaths?: AgentsViewPathsOptions;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function buildLookup(rows: DashboardSessionRowLike[]): BotmuxSessionLookup {
  const map = new Map<string, {
    botName?: string;
    larkAppId?: string;
    cliId?: string;
    title?: string;
    status?: string;
  }>();
  for (const r of rows) {
    const sid = r.sessionId?.trim().toLowerCase();
    if (!sid) continue;
    map.set(sid, {
      ...(r.botName ? { botName: r.botName } : {}),
      ...(r.larkAppId ? { larkAppId: r.larkAppId } : {}),
      ...(r.cliId ? { cliId: r.cliId } : {}),
      ...(r.title ? { title: r.title } : {}),
      ...(r.status ? { status: r.status } : {}),
    });
  }
  return {
    get(sessionId: string) {
      return map.get(sessionId.toLowerCase());
    },
  };
}

/**
 * Native Dashboard HTTP routes for full multi-harness execution trajectories
 * (`/api/insights/trajectory/*`), powered by local AgentsView archive when present.
 *
 * Auth: none of these routes are on PUBLIC_READ_PATHS, and every route explicitly
 * checks `canManageHost === true` (fail-closed) since full trajectories include
 * thinking chains and tool execution inputs/outputs.
 */
export async function handleInsightsTrajectoryApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: InsightsTrajectoryApiDeps,
): Promise<boolean> {
  if (!url.pathname.startsWith('/api/insights/trajectory')) return false;
  if (!deps.canManageHost) {
    sendJson(res, 403, { ok: false, error: 'forbidden' });
    return true;
  }

  const paths = deps.agentsViewPaths ?? {};
  // Non-owner co-managers are scoped strictly to Botmux-linked sessions and cannot mutate host config
  const isHostOwner = deps.isHostOwner !== false;

  if (req.method === 'GET' && url.pathname === '/api/insights/trajectory/status') {
    const status = getAgentsViewTrajectoryStatus({ ...paths, botmuxOnly: !isHostOwner });
    sendJson(res, 200, {
      ok: true,
      ...status,
      ...(isHostOwner ? {} : { dbPath: null, binaryPath: null, botmuxAntigravityDirs: null }),
    });
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/insights/trajectory/sessions') {
    const agent = url.searchParams.get('agent') ?? undefined;
    const q = url.searchParams.get('q') ?? undefined;
    const limit = parseInt(url.searchParams.get('limit') ?? '80', 10) || 80;
    const offset = parseInt(url.searchParams.get('offset') ?? '0', 10) || 0;
    const botmuxOnly = !isHostOwner
      || url.searchParams.get('botmux_only') === '1'
      || url.searchParams.get('botmux_only') === 'true';
    const botmuxLookup = buildLookup(deps.listSessions());
    const result = listAgentsViewTrajectorySessions({
      ...paths,
      agent,
      q,
      limit,
      offset,
      botmuxOnly,
      botmuxLookup,
    });
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  const bySessionMatch = url.pathname.match(/^\/api\/insights\/trajectory\/by-session\/([^/]+)$/);
  if (req.method === 'GET' && bySessionMatch) {
    let rawId: string;
    try {
      rawId = decodeURIComponent(bySessionMatch[1]!);
    } catch {
      sendJson(res, 400, { ok: false, error: 'bad_session_id' });
      return true;
    }
    const limit = parseInt(url.searchParams.get('limit') ?? '100', 10) || 100;
    const offset = parseInt(url.searchParams.get('offset') ?? '0', 10) || 0;
    const rows = deps.listSessions();
    const botmuxLookup = buildLookup(rows);
    const matchedRow = deps.getSession?.(rawId) ?? rows.find(r => r.sessionId === rawId);
    const cliSessionId = url.searchParams.get('cliSessionId') ?? matchedRow?.cliSessionId;
    const result = getAgentsViewSessionTrajectory(rawId, {
      ...paths,
      ...(cliSessionId ? { cliSessionId } : {}),
      limit,
      offset,
      botmuxOnly: !isHostOwner,
      botmuxLookup,
    });
    if (!isHostOwner && result.found && !result.session?.botmux) {
      sendJson(res, 403, { ok: false, error: 'host_owner_required' });
      return true;
    }
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/insights/trajectory/search') {
    const q = url.searchParams.get('q') ?? '';
    const agent = url.searchParams.get('agent') ?? undefined;
    const limit = parseInt(url.searchParams.get('limit') ?? '30', 10) || 30;
    const botmuxLookup = buildLookup(deps.listSessions());
    const result = searchAgentsViewTrajectories(q, {
      ...paths,
      agent,
      botmuxOnly: !isHostOwner,
      limit,
      botmuxLookup,
    });
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  if (req.method === 'GET' && url.pathname === '/api/insights/trajectory/usage') {
    const result = getAgentsViewUsageSummary({ ...paths, botmuxOnly: !isHostOwner });
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  if (req.method === 'POST' && url.pathname === '/api/insights/trajectory/sync') {
    if (!isHostOwner) {
      sendJson(res, 403, { ok: false, error: 'host_owner_required' });
      return true;
    }
    if (!deps.enforceCsrf || !deps.enforceCsrf()) {
      if (!res.writableEnded) sendJson(res, 403, { ok: false, error: 'missing_csrf' });
      return true;
    }
    const result = await triggerAgentsViewNativeSync(paths);
    deps.invalidateInsightsSummary?.();
    sendJson(res, result.ok ? 200 : 500, result);
    return true;
  }

  sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
  return true;
}
