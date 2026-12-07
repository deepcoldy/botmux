import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DaemonProxyDeps } from './daemon-proxy-routes.js';
import type { DashboardRequestIdentity } from './request-identity.js';
import { guardControlRequest, type ControlCsrfTokens } from './control-csrf.js';
import { jsonRes } from './http.js';
import { isUsableOpenId } from '../utils/user-token.js';

export async function handleTriggerUserAuthProxy(
  req: IncomingMessage, res: ServerResponse, url: URL,
  deps: Pick<DaemonProxyDeps, 'proxyToDaemon'>,
  identity: DashboardRequestIdentity | null, tokens: ControlCsrfTokens,
): Promise<boolean> {
  const match = /^\/api\/bots\/([^/]+)\/trigger-user-auth\/users(?:\/([^/]+))?$/.exec(url.pathname);
  if (!match) return false;
  // Separate from the public aggregate: a credential roster is host management data.
  if (!identity?.canManageHost) {
    jsonRes(res, 403, { ok: false, error: 'management_required' });
    return true;
  }
  const deleting = Boolean(match[2]);
  if (req.method !== (deleting ? 'DELETE' : 'GET')) {
    jsonRes(res, 405, { ok: false, error: 'method_not_allowed' });
    return true;
  }
  if (deleting) {
    const guard = guardControlRequest({ headers: req.headers, authSessionId: identity.authSessionId, tokens });
    if (!guard.ok) { jsonRes(res, guard.status, { ok: false, error: guard.error }); return true; }
  }
  let appId: string, openId = '';
  try { appId = decodeURIComponent(match[1]!); openId = deleting ? decodeURIComponent(match[2]!) : ''; }
  catch { jsonRes(res, 400, { ok: false, error: 'invalid_identifier' }); return true; }
  if (!/^cli_[A-Za-z0-9_-]{1,128}$/.test(appId) || (deleting && (!/^(?:ou_|on_)[A-Za-z0-9_-]{1,128}$/.test(openId) || !isUsableOpenId(openId)))) {
    jsonRes(res, 400, { ok: false, error: 'invalid_identifier' });
    return true;
  }
  const upstreamPath = '/api/bot-trigger-user-auth/users' + (deleting ? '/' + encodeURIComponent(openId) : '');
  const controller = new AbortController();
  const abort = () => controller.abort();
  const closed = () => { if (!res.writableEnded) abort(); };
  // Reads can be stopped on navigation. A confirmed revocation finishes even
  // when its browser disconnects, preserving the existing logout contract.
  if (!deleting) {
    req.once('aborted', abort); res.once('close', closed);
    if (req.aborted || res.destroyed) abort();
  }
  try {
    if (controller.signal.aborted) return true;
    const upstream = await deps.proxyToDaemon(appId, upstreamPath, { method: req.method, ...(!deleting ? { signal: controller.signal } : {}) });
    const text = await upstream.text();
    if (controller.signal.aborted) return true;
    res.writeHead(upstream.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(text);
  } catch {
    if (!controller.signal.aborted) jsonRes(res, 502, { ok: false, error: 'authorization_service_unavailable' });
  } finally {
    if (!deleting) { req.off('aborted', abort); res.off('close', closed); }
  }
  return true;
}
