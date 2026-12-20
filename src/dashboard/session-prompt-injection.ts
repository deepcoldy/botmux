import type { IncomingMessage, ServerResponse } from 'node:http';
import { agentLinkedBots, type AgentProfilesDoc } from './agent-profiles-model.js';

type PromptMode = 'none' | 'default';
export class SessionPromptScopeError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export interface ResolvedPromptScope {
  botIds: string[];
  mode: PromptMode;
  /** Mode and targets are derived from the selected Bot or Agent configuration. */
  kind: 'bot' | 'agent';
}

function parseExpectedSnapshot(body: Record<string, unknown>): { mode: PromptMode; botIds: string[] } {
  if (!body.expected || typeof body.expected !== 'object' || Array.isArray(body.expected)) {
    throw new SessionPromptScopeError(400, 'invalid_update_scope');
  }
  const expected = body.expected as { mode?: unknown; botIds?: unknown };
  if ((expected.mode !== 'none' && expected.mode !== 'default') || !Array.isArray(expected.botIds)
    || !expected.botIds.length || expected.botIds.length > 1000
    || expected.botIds.some(id => typeof id !== 'string') || new Set(expected.botIds).size !== expected.botIds.length) {
    throw new SessionPromptScopeError(400, 'invalid_update_scope');
  }
  return { mode: expected.mode, botIds: expected.botIds as string[] };
}

/** Resolve Bot or Agent targets from saved configuration and verify the confirmed snapshot. */
export function resolveSessionPromptScope(
  body: Record<string, unknown>,
  bots: readonly { larkAppId: string; promptInjection?: PromptMode }[],
  agents: AgentProfilesDoc | null,
): ResolvedPromptScope {
  if (typeof body.botId === 'string') {
    if (Object.keys(body).length !== 2) throw new SessionPromptScopeError(400, 'invalid_update_scope');
    const expected = parseExpectedSnapshot(body);
    if (!agents) throw new SessionPromptScopeError(503, 'configuration_unavailable');
    const expectedIds = new Set(expected.botIds);
    const bot = bots.find(bot => bot.larkAppId === body.botId);
    if (!bot) throw new SessionPromptScopeError(400, 'invalid_bot_scope');
    const agent = agents.agents.find(agent => agent.id === agents.links[bot.larkAppId]);
    if (agent?.promptInjection) throw new SessionPromptScopeError(409, 'agent_managed_prompt_injection');
    const scope: ResolvedPromptScope = { kind: 'bot', botIds: [bot.larkAppId], mode: bot.promptInjection ?? 'default' };
    if (scope.mode !== expected.mode || scope.botIds.length !== expectedIds.size || scope.botIds.some(id => !expectedIds.has(id))) {
      throw new SessionPromptScopeError(409, 'prompt_injection_scope_changed');
    }
    return scope;
  }
  if (typeof body.agentId === 'string') {
    if (Object.keys(body).length !== 2) throw new SessionPromptScopeError(400, 'invalid_update_scope');
    const expected = parseExpectedSnapshot(body);
    if (!agents) throw new SessionPromptScopeError(503, 'configuration_unavailable');
    const expectedIds = new Set(expected.botIds);
    const agent = agents.agents.find(agent => agent.id === body.agentId);
    if (!agent?.promptInjection) throw new SessionPromptScopeError(409, 'agent_prompt_injection_not_managed');
    const botIds = agentLinkedBots(agents, agent.id).filter(id => bots.some(bot => bot.larkAppId === id));
    if (!botIds.length) throw new SessionPromptScopeError(400, 'no_linked_bots');
    const mode = agent.promptInjection.mode;
    if (botIds.some(id => (bots.find(bot => bot.larkAppId === id)!.promptInjection ?? 'default') !== mode)) {
      throw new SessionPromptScopeError(409, 'agent_prompt_injection_not_synced');
    }
    const scope: ResolvedPromptScope = { kind: 'agent', botIds, mode };
    if (scope.mode !== expected.mode || scope.botIds.length !== expectedIds.size || scope.botIds.some(id => !expectedIds.has(id))) {
      throw new SessionPromptScopeError(409, 'prompt_injection_scope_changed');
    }
    return scope;
  }
  throw new SessionPromptScopeError(400, 'invalid_update_scope');
}

export interface SessionPromptInjectionBulkDeps {
  allowed(): boolean;
  bots(): string[];
  resolveScope(body: Record<string, unknown>): Promise<ResolvedPromptScope>;
  readBody(req: IncomingMessage): Promise<unknown>;
  proxy(bot: string, path: string, init: RequestInit): Promise<Response>;
  respond(res: ServerResponse, status: number, body: unknown): void;
}

/** The dashboard fans out; each daemon exclusively mutates its own session store. */
export async function handleSessionPromptInjectionBulkRoute(
  req: IncomingMessage, res: ServerResponse, url: URL, deps: SessionPromptInjectionBulkDeps,
): Promise<boolean> {
  if (url.pathname !== '/api/session-prompt-injection' || !['POST', 'GET'].includes(req.method ?? '')) return false;
  if (!deps.allowed()) { deps.respond(res, 403, { ok: false, error: 'forbidden' }); return true; }
  let body: Record<string, unknown> = {};
  let scope: ResolvedPromptScope | undefined;
  if (req.method === 'POST') {
    try {
      const parsed = await deps.readBody(req);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('bad_json');
      body = parsed as Record<string, unknown>;
    } catch { deps.respond(res, 400, { ok: false, error: 'bad_json' }); return true; }
    try { scope = await deps.resolveScope(body); }
    catch (error) {
      deps.respond(res, error instanceof SessionPromptScopeError ? error.status : 503,
        { ok: false, error: error instanceof SessionPromptScopeError ? error.message : 'configuration_unavailable' });
      return true;
    }
  }
  const configured = [...new Set(deps.bots())];
  // POST targets are server-resolved; re-check defensively. GET is a status read:
  // ids that vanished mid-update are reported per-bot instead of failing the whole poll.
  let targets: string[];
  const synthetic: unknown[] = [];
  if (req.method === 'POST') {
    const requested = scope!.botIds;
    if (!Array.isArray(requested) || !requested.length || requested.length > 1000
      || requested.some(id => typeof id !== 'string' || !configured.includes(id))) {
      deps.respond(res, 400, { ok: false, error: 'invalid_bot_scope' }); return true;
    }
    targets = [...new Set(requested as string[])];
  } else {
    const raw = url.searchParams.get('botIds');
    if (raw === null) {
      deps.respond(res, 400, { ok: false, error: 'invalid_bot_scope' }); return true;
    } else {
      const requested = raw.split(',');
      if (!requested.length || requested.length > 1000 || requested.some(id => typeof id !== 'string' || id.length === 0)) {
        deps.respond(res, 400, { ok: false, error: 'invalid_bot_scope' }); return true;
      }
      const unique = [...new Set(requested)];
      for (const id of unique) {
        if (!configured.includes(id)) synthetic.push({ botId: id, ok: false, error: 'bot_not_configured' });
      }
      targets = unique.filter(id => configured.includes(id));
    }
  }
  const results: unknown[] = [...synthetic];
  // Bound concurrent daemon requests while preserving every target's result.
  for (let offset = 0; offset < targets.length; offset += 4) {
    results.push(...await Promise.all(targets.slice(offset, offset + 4).map(async botId => {
      try {
        const response = await deps.proxy(botId, '/api/session-prompt-injection', {
          method: req.method,
          ...(req.method === 'POST' ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: scope!.mode }) } : {}),
        });
        const result = await response.json() as Record<string, unknown>;
        return { botId, ...result, ...(response.ok ? {} : { ok: false, error: result.error ?? `http_${response.status}` }) };
      } catch { return { botId, ok: false, error: 'daemon_unavailable' }; }
    })));
  }
  deps.respond(res, 200, { ok: true, results });
  return true;
}
