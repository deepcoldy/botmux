import type { IncomingMessage, ServerResponse } from 'node:http';

export interface SessionPromptInjectionBulkDeps {
  allowed(): boolean;
  bots(): string[];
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
  if (req.method === 'POST') {
    try {
      const parsed = await deps.readBody(req);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('bad_json');
      body = parsed as Record<string, unknown>;
    } catch { deps.respond(res, 400, { ok: false, error: 'bad_json' }); return true; }
    if (body.mode !== 'none' && body.mode !== 'default') {
      deps.respond(res, 400, { ok: false, error: 'invalid_prompt_injection' }); return true;
    }
  }
  const configured = [...new Set(deps.bots())];
  const requested = req.method === 'POST' ? body.botIds : url.searchParams.get('botIds')?.split(',');
  if (requested !== undefined && (!Array.isArray(requested) || !requested.length || requested.length > 1000
    || requested.some(id => typeof id !== 'string' || !configured.includes(id)))) {
    deps.respond(res, 400, { ok: false, error: 'invalid_bot_scope' }); return true;
  }
  const targets = requested === undefined ? configured : [...new Set(requested as string[])];
  const results: unknown[] = [];
  // Bound concurrent daemon requests while preserving every target's result.
  for (let offset = 0; offset < targets.length; offset += 4) {
    results.push(...await Promise.all(targets.slice(offset, offset + 4).map(async botId => {
      try {
        const response = await deps.proxy(botId, '/api/session-prompt-injection', {
          method: req.method,
          ...(req.method === 'POST' ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: body.mode }) } : {}),
        });
        const result = await response.json() as Record<string, unknown>;
        return { botId, ...result, ...(response.ok ? {} : { ok: false, error: result.error ?? `http_${response.status}` }) };
      } catch { return { botId, ok: false, error: 'daemon_unavailable' }; }
    })));
  }
  deps.respond(res, 200, { ok: true, results });
  return true;
}
