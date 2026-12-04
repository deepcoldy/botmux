import type { IncomingMessage, ServerResponse } from 'node:http';
import type { BotConfig } from '../bot-registry.js';
import { readWorkspaceAgents, saveWorkspaceAgents, WorkspaceAgentsError, MAX_WORKSPACE_AGENTS_BYTES, type WorkspaceAgentsEdit } from '../services/bot-workspace-agents.js';
import { FileLockTimeoutError } from '../utils/file-lock.js';
import { guardControlRequest, type ControlCsrfTokens } from './control-csrf.js';
import type { DashboardRequestIdentity } from './request-identity.js';
import { jsonRes } from './http.js';
import { readJsonBodyWithLimit } from './trigger-api.js';

export async function handleBotWorkspaceAgentsApi(req: IncomingMessage, res: ServerResponse, url: URL, deps: {
  hostAdmin: boolean;
  identity: DashboardRequestIdentity | null;
  csrfTokens: ControlCsrfTokens;
  getBot(appId: string): BotConfig | undefined;
}): Promise<boolean> {
  const match = /^\/api\/bots\/([^/]+)\/workspace-agents$/.exec(url.pathname);
  if (!match) return false;
  res.setHeader('cache-control', 'no-store');
  const reply = (status: number, body: unknown) => { jsonRes(res, status, body); return true; };
  // Project instructions are host files. Workbench viewers and platform
  // co-managers cannot gain filesystem access through a configuration page.
  if (!deps.hostAdmin || !deps.identity) return reply(403, { ok: false, error: 'host_admin_required' });
  if (req.method !== 'GET' && req.method !== 'PUT') return reply(405, { ok: false, error: 'method_not_allowed' });
  if (req.method === 'PUT') {
    const guard = guardControlRequest({ headers: req.headers, authSessionId: deps.identity.authSessionId, tokens: deps.csrfTokens });
    if (!guard.ok) return reply(guard.status, { ok: false, error: guard.error });
  }
  try {
    const appId = decodeURIComponent(match[1]);
    const getBot = () => {
      const bot = deps.getBot(appId);
      if (!bot) throw new WorkspaceAgentsError('bot_not_found', 404);
      return bot;
    };
    if (req.method === 'GET') return reply(200, { ok: true, ...readWorkspaceAgents(getBot()) });
    let body: WorkspaceAgentsEdit;
    try {
      const value = await readJsonBodyWithLimit(req, MAX_WORKSPACE_AGENTS_BYTES * 6 + 4096);
      if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).some(key => !['content', 'revision', 'directoryRevision', 'expectedContent'].includes(key))) throw new Error();
      body = value as WorkspaceAgentsEdit;
    } catch { return reply(400, { ok: false, error: 'invalid_agents_edit' }); }
    return reply(200, { ok: true, ...saveWorkspaceAgents(getBot, body) });
  } catch (error) {
    if (error instanceof WorkspaceAgentsError) return reply(error.status, { ok: false, error: error.code });
    if (error instanceof FileLockTimeoutError) return reply(409, { ok: false, error: 'agents_busy' });
    return reply(503, { ok: false, error: 'agents_unavailable' });
  }
}
