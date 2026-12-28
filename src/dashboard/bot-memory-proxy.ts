/**
 * Dashboard → owning daemon IPC proxy for Bot long-term memory management
 * (`/api/bots/:appId/memory` and its sub-routes).
 *
 * Security model matches `handleOncallImprovementProxy`'s `traces` branch:
 * - Requires `identity?.canManageHost === true` (403 `owner_required`).
 * - Non-GET requests (`POST` / `PUT` / `DELETE`) require `guardControlRequest`
 *   (same-origin proof + session-bound CSRF token). When an authorized,
 *   same-origin manager presents a stale `x-botmux-csrf` (`control_csrf_invalid`),
 *   returns a `renewedCsrf` with `cache-control: no-store` without forwarding.
 * - Injects trusted `x-botmux-memory-app` from the decoded route `:appId`
 *   (never forwarding any client-supplied header of the same name).
 * - Enforces per-route request body size caps and marks all responses `no-store`.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  BOT_MEMORY_APP_HEADER,
  BOT_MEMORY_ACTOR_HEADER,
  isValidMemoryEtag,
  validateRelativeMemoryPathSyntax,
} from '../services/bot-memory.js';
import { guardControlRequest, type ControlCsrfTokens } from './control-csrf.js';
import type { DaemonProxyDeps } from './daemon-proxy-routes.js';
import { jsonRes } from './http.js';
import type { DashboardRequestIdentity } from './request-identity.js';
import { BOT_MEMORY_SETTINGS_PUT_MAX_BYTES } from '../services/bot-memory-rules.js';

export const BOT_MEMORY_PAGE_PUT_MAX_BYTES = 512 * 1024;
export const BOT_MEMORY_NOTES_POST_MAX_BYTES = 64 * 1024;
export const BOT_MEMORY_DEFAULT_MUTATION_MAX_BYTES = 16 * 1024;

type BotMemoryAction =
  | ''
  | 'enable'
  | 'disable'
  | 'page'
  | 'notes'
  | 'compile'
  | 'settings'
  | 'lint'
  | 'history'
  | 'rollback';

const MEMORY_ROUTE_RE =
  /^\/api\/bots\/([^/]+)\/memory(?:\/(enable|disable|page|notes|compile|settings|lint|history|rollback))?$/;

const MEMORY_PROPOSAL_ROUTE_RE =
  /^\/api\/bots\/([^/]+)\/memory\/proposals\/([^/]+)\/(approve|reject)$/;

const ALLOWED_METHODS: Readonly<Record<BotMemoryAction, ReadonlySet<string>>> = {
  '': new Set(['GET']),
  enable: new Set(['POST']),
  disable: new Set(['POST']),
  page: new Set(['GET', 'PUT', 'DELETE']),
  notes: new Set(['POST']),
  compile: new Set(['POST']),
  settings: new Set(['PUT']),
  lint: new Set(['POST']),
  history: new Set(['GET']),
  rollback: new Set(['POST']),
};

function replyNoStore(res: ServerResponse, status: number, payload: unknown): true {
  res.setHeader('cache-control', 'no-store');
  jsonRes(res, status, payload);
  return true;
}

function maxBodyBytesFor(action: BotMemoryAction, method: string): number {
  if (action === 'page' && method === 'PUT') return BOT_MEMORY_PAGE_PUT_MAX_BYTES;
  if (action === 'notes' && method === 'POST') return BOT_MEMORY_NOTES_POST_MAX_BYTES;
  if (action === 'settings' && method === 'PUT') return BOT_MEMORY_SETTINGS_PUT_MAX_BYTES;
  return BOT_MEMORY_DEFAULT_MUTATION_MAX_BYTES;
}

async function ensureBoundedEmptyOrSmallBody(req: IncomingMessage, maxBytes: number): Promise<boolean> {
  const declared = req.headers['content-length'];
  if (typeof declared === 'string' && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    req.resume();
    return false;
  }
  if (!req.headers['transfer-encoding'] && (!declared || declared === '0')) {
    return true;
  }
  let total = 0;
  for await (const chunk of req) {
    total += Buffer.isBuffer(chunk) ? chunk.byteLength : Buffer.byteLength(String(chunk));
    if (total > maxBytes) {
      req.resume();
      return false;
    }
  }
  return true;
}

export async function handleBotMemoryProxy(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: DaemonProxyDeps,
  identity: Pick<DashboardRequestIdentity, 'canManageHost' | 'authSessionId' | 'kind' | 'principalUnionId'> | null,
  csrfTokens: ControlCsrfTokens,
): Promise<boolean> {
  const proposalMatch = MEMORY_PROPOSAL_ROUTE_RE.exec(url.pathname);
  const match = proposalMatch ? null : MEMORY_ROUTE_RE.exec(url.pathname);
  if (!proposalMatch && !match) return false;

  const method = (req.method ?? 'GET').toUpperCase();
  const action = (match?.[2] ?? '') as BotMemoryAction;
  const proposalAction = proposalMatch?.[3] as 'approve' | 'reject' | undefined;
  if (proposalMatch ? method !== 'POST' : !ALLOWED_METHODS[action].has(method)) {
    return replyNoStore(res, 405, { ok: false, error: 'method_not_allowed' });
  }
  if (!identity?.canManageHost) {
    return replyNoStore(res, 403, { ok: false, error: 'owner_required' });
  }

  let appId: string;
  try {
    appId = decodeURIComponent((proposalMatch ?? match)![1]!);
  } catch {
    return replyNoStore(res, 400, { ok: false, error: 'invalid_app_id' });
  }
  if (!appId) {
    return replyNoStore(res, 400, { ok: false, error: 'invalid_app_id' });
  }

  let proposalId: string | undefined;
  if (proposalMatch) {
    try {
      proposalId = decodeURIComponent(proposalMatch[2]!);
    } catch {
      return replyNoStore(res, 400, { ok: false, error: 'invalid_proposal_id' });
    }
    if (!proposalId || /[\\/]|\.\./.test(proposalId)) {
      return replyNoStore(res, 400, { ok: false, error: 'invalid_proposal_id' });
    }
  }

  let body: string | undefined;
  if (method !== 'GET') {
    const guard = guardControlRequest({
      headers: req.headers,
      authSessionId: identity.authSessionId,
      tokens: csrfTokens,
    });
    if (!guard.ok) {
      // Only a same-origin, authorized manager sending a stale CSRF header may renew.
      const renew = guard.error === 'control_csrf_invalid' && Boolean(req.headers['x-botmux-csrf']);
      return replyNoStore(res, guard.status, {
        ok: false,
        error: guard.error,
        ...(renew ? { renewedCsrf: csrfTokens.mint(identity.authSessionId) } : {}),
      });
    }

    const maxBytes = proposalMatch ? BOT_MEMORY_DEFAULT_MUTATION_MAX_BYTES : maxBodyBytesFor(action, method);
    if (method === 'DELETE') {
      const withinCap = await ensureBoundedEmptyOrSmallBody(req, maxBytes);
      if (!withinCap) {
        return replyNoStore(res, 413, { ok: false, error: 'body_too_large' });
      }
    } else {
      try {
        body = JSON.stringify(await deps.readJsonBody(req, maxBytes));
      } catch (err) {
        return replyNoStore(res, deps.isBodyTooLarge(err) ? 413 : 400, {
          ok: false,
          error: deps.isBodyTooLarge(err) ? 'body_too_large' : 'bad_json',
        });
      }
    }
  }

  let query = '';
  if (!proposalMatch && action === 'page' && (method === 'GET' || method === 'DELETE')) {
    const rawPath = url.searchParams.get('path');
    if (!validateRelativeMemoryPathSyntax(rawPath)) {
      return replyNoStore(res, 400, { ok: false, error: 'invalid_path' });
    }
    const params = new URLSearchParams({ path: rawPath! });
    if (method === 'DELETE' && url.searchParams.has('etag')) {
      const etag = url.searchParams.get('etag')!;
      if (!isValidMemoryEtag(etag)) {
        return replyNoStore(res, 400, { ok: false, error: 'invalid_etag' });
      }
      params.set('etag', etag);
    }
    query = `?${params.toString()}`;
  }

  const upstreamPath = proposalMatch
    ? `/api/bot-memory/proposals/${encodeURIComponent(proposalId!)}/${proposalAction!}`
    : `/api/bot-memory${action ? `/${action}` : ''}${query}`;
  const response = await deps.proxyToDaemon(appId, upstreamPath, {
    method,
    ...(body !== undefined ? { body } : {}),
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      [BOT_MEMORY_APP_HEADER]: appId,
      [BOT_MEMORY_ACTOR_HEADER]: identity.kind === 'legacy-dashboard' ? 'legacy' : (identity.principalUnionId ?? ''),
    },
  });
  res.writeHead(response.status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
  });
  res.end(await response.text());
  return true;
}
