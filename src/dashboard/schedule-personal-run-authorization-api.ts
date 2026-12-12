import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DaemonProxyDeps } from './daemon-proxy-routes.js';
import type { DashboardRequestIdentity } from './request-identity.js';
import { guardControlRequest, type ControlCsrfTokens } from './control-csrf.js';
import { dashboardScheduleWriteHeaders } from '../core/dashboard-schedule-creator.js';
import { jsonRes } from './http.js';

export async function handleSchedulePersonalRunAuthorizationProxy(
  req: IncomingMessage, res: ServerResponse, url: URL,
  deps: Pick<DaemonProxyDeps, 'proxyToDaemon' | 'readJsonBody'> & Partial<Pick<DaemonProxyDeps, 'isBodyTooLarge'>>,
  identity: DashboardRequestIdentity | null, tokens: ControlCsrfTokens, platformBound: boolean,
): Promise<boolean> {
  const match = /^\/api\/bots\/([^/]+)\/schedules\/([^/]+)\/personal-run-authorization(\/status)?$/.exec(url.pathname);
  if (!match) return false;
  if (!identity?.canManageHost) {
    jsonRes(res, 403, { ok: false, error: 'management_required' }); return true;
  }
  const statusQuery = Boolean(match[3]);
  if (statusQuery ? req.method !== 'POST' : req.method !== 'GET' && req.method !== 'PUT') {
    jsonRes(res, 405, { ok: false, error: 'method_not_allowed' }); return true;
  }
  const writing = req.method === 'PUT';
  if (writing || statusQuery) {
    const guard = guardControlRequest({ headers: req.headers, authSessionId: identity.authSessionId, tokens });
    if (!guard.ok) { jsonRes(res, guard.status, { ok: false, error: guard.error }); return true; }
  }
  let appId: string, taskId: string;
  try { appId = decodeURIComponent(match[1]!); taskId = decodeURIComponent(match[2]!); }
  catch { jsonRes(res, 400, { ok: false, error: 'invalid_identifier' }); return true; }
  if (!/^cli_[A-Za-z0-9_-]{1,128}$/.test(appId) || !/^[A-Za-z0-9_-]{1,128}$/.test(taskId)) {
    jsonRes(res, 400, { ok: false, error: 'invalid_identifier' }); return true;
  }
  let body: string | undefined;
  if (writing || statusQuery) {
    try {
      const parsed = await deps.readJsonBody(req, 4096);
      if (statusQuery && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
        || Object.keys(parsed).length !== 0)) {
        jsonRes(res, 400, { ok: false, error: 'invalid_status_query' }); return true;
      }
      if (writing) body = JSON.stringify(parsed);
    }
    catch (error) {
      const oversized = deps.isBodyTooLarge?.(error) === true;
      jsonRes(res, oversized ? 413 : 400, { ok: false, error: oversized ? 'body_too_large' : 'bad_json' }); return true;
    }
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  const closed = () => { if (!res.writableEnded) abort(); };
  if (!writing) {
    req.once('aborted', abort); res.once('close', closed);
    if (req.aborted || res.destroyed) abort();
  }
  try {
    if (controller.signal.aborted) return true;
    const upstream = await deps.proxyToDaemon(appId, `/api/schedules/${encodeURIComponent(taskId)}/personal-run-authorization`, {
      method: writing ? 'PUT' : 'GET', headers: dashboardScheduleWriteHeaders(req, platformBound),
      ...(writing ? { body } : { signal: controller.signal }),
    });
    const text = await upstream.text();
    if (controller.signal.aborted) return true;
    res.writeHead(upstream.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(text);
  } catch {
    if (!controller.signal.aborted) jsonRes(res, 502, { ok: false, error: 'authorization_service_unavailable' });
  } finally {
    if (!writing) { req.off('aborted', abort); res.off('close', closed); }
  }
  return true;
}
