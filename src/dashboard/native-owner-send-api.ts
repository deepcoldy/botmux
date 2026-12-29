/**
 * Dashboard HTTP routes for native `im:message.send_as_user` capability probe,
 * per-Bot switch persistence, on-demand OAuth authorization, and session-history
 * preview/confirm/ACK endpoints.
 *
 * Security invariants:
 * - Every route requires `isLegacyDashboardHostAdmin(identity)` (local host
 *   owner only — guests, H5 sessions, unauthenticated visitors, and platform
 *   co-managers are rejected with 403).
 * - Every PUT/POST route requires `guardControlRequest` (same-origin + CSRF).
 * - Never leaks access tokens, refresh tokens, app secrets, or raw Feishu bodies.
 * - Client-supplied target overrides on session preview/confirm fail fast at
 *   the Dashboard edge before touching any daemon.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { BotConfig } from '../bot-registry.js';
import type { GlobalConfig } from '../global-config.js';
import { normalizeBrand } from '../im/lark/lark-runtime-hosts.js';
import { syncHostedOAuthTransport } from '../im/lark/hosted/hosted-oauth-client.js';
import { SEND_AS_USER_OAUTH_SCOPES } from '../utils/lark-scope-catalog.js';
import { generateAuthUrl } from '../utils/user-token.js';
import { isUsableOpenId } from '../utils/open-id.js';
import { extractAuthUrlScopes, parseNativeOwnerSendToggleBody } from '../core/native-owner-send-policy.js';
import {
  NativeOwnerSendProbeCoordinator,
  type NativeOwnerProbeIdentity,
  type NativeOwnerSendProbeDeps,
} from '../core/native-owner-send-probe.js';
import {
  NativeOwnerSendError,
  parseNativeOwnerSendConfirmBody,
  parseNativeOwnerSendPreviewBody,
} from '../core/native-owner-send.js';
import { setBotNativeOwnerSendEnabled } from '../services/native-owner-send-store.js';
import { isValidNativeOwnerSendSessionId } from '../services/native-owner-send-ledger.js';
import {
  controlRequestOriginState,
  guardControlRequest,
  refererMatchesHost,
  type ControlCsrfTokens,
} from './control-csrf.js';
import { isLegacyDashboardHostAdmin, type DashboardRequestIdentity } from './request-identity.js';

const APP_ID_RE = /^cli_[A-Za-z0-9_-]{1,128}$/;
const MESSAGE_ID_RE = /^om_[A-Za-z0-9_-]{1,128}$/;
const MAX_BOT_BODY_BYTES = 8 * 1024;
const MAX_PREVIEW_BODY_BYTES = 96 * 1024;
const MAX_CONFIRM_BODY_BYTES = 96 * 1024;
const PROXY_STATUS_TIMEOUT_MS = 12_000;
const PROXY_SEND_TIMEOUT_MS = 25_000;

export interface NativeOwnerSendDashboardApiDeps {
  identity: DashboardRequestIdentity | null;
  csrfTokens: ControlCsrfTokens;
  loadBot(appId: string): BotConfig | undefined;
  readGlobalConfig(): Pick<GlobalConfig, 'personalSubstitute'> | undefined;
  hasOnlineDaemon(appId: string): boolean;
  ownerOfSession(sessionId: string): string | undefined;
  proxyToDaemon(larkAppId: string, daemonPath: string, init: RequestInit): Promise<Response>;
  readJsonBody(req: IncomingMessage, maxBytes?: number): Promise<unknown>;
  isBodyTooLarge?(err: unknown): boolean;
  resolveOfflineOwner?(bot: BotConfig): NativeOwnerProbeIdentity;
  probeCoordinator?: NativeOwnerSendProbeCoordinator;
  probeDeps?: NativeOwnerSendProbeDeps;
  persistOfflineToggle?: typeof setBotNativeOwnerSendEnabled;
  authorize?: typeof generateAuthUrl;
  syncHosted?: typeof syncHostedOAuthTransport;
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.destroyed || res.headersSent || res.writableEnded) return;
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(payload.byteLength),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(payload);
}

function defaultResolveOfflineOwner(bot: BotConfig): NativeOwnerProbeIdentity {
  const entries = (bot.allowedUsers ?? []).map(entry => String(entry ?? '').trim()).filter(Boolean);
  const explicitOpen = typeof bot.ownerOpenId === 'string' && isUsableOpenId(bot.ownerOpenId.trim())
    ? bot.ownerOpenId.trim()
    : undefined;
  const explicitUnion = typeof bot.ownerUnionId === 'string' && /^on_[A-Za-z0-9_-]{1,125}$/.test(bot.ownerUnionId.trim())
    ? bot.ownerUnionId.trim()
    : undefined;
  // Mirror strict `explicitOwner`: an explicit ownerOpenId must still belong to
  // allowedUsers, and declaring ownerUnionId without a matching ownerOpenId
  // fails closed offline rather than combining another user's openId.
  if (explicitOpen) {
    if (!entries.includes(explicitOpen)) return { state: 'unresolved' };
    if (explicitUnion && !entries.includes(explicitUnion)) return { state: 'unresolved' };
    return { state: 'resolved', openId: explicitOpen, ...(explicitUnion ? { unionId: explicitUnion } : {}) };
  }
  if (explicitUnion) {
    return { state: 'unresolved' };
  }
  const openIds = [...new Set(entries.filter(entry => isUsableOpenId(entry)))];
  if (entries.length > 0 && openIds.length === 1 && entries.every(entry => entry === openIds[0])) {
    return { state: 'resolved', openId: openIds[0] };
  }
  if (openIds.length > 1) {
    return { state: 'ambiguous' };
  }
  return { state: 'unresolved' };
}

function enforceReadOrigin(req: IncomingMessage, res: ServerResponse): boolean {
  const originState = controlRequestOriginState(req.headers);
  if (originState === 'foreign' || (originState === 'unknown' && req.headers.referer && !refererMatchesHost(req.headers))) {
    writeJson(res, 403, { ok: false, error: 'control_origin_forbidden' });
    return false;
  }
  return true;
}

function enforceHostAdmin(
  res: ServerResponse,
  identity: DashboardRequestIdentity | null,
): identity is DashboardRequestIdentity {
  if (!isLegacyDashboardHostAdmin(identity)) {
    writeJson(res, 403, { ok: false, error: 'native_owner_send_admin_required' });
    return false;
  }
  return true;
}

function enforceWriteCsrf(
  req: IncomingMessage,
  res: ServerResponse,
  identity: DashboardRequestIdentity,
  csrfTokens: ControlCsrfTokens,
): boolean {
  const verdict = guardControlRequest({
    headers: req.headers,
    authSessionId: identity.authSessionId,
    tokens: csrfTokens,
  });
  if (!verdict.ok) {
    writeJson(res, verdict.status, { ok: false, error: verdict.error });
    return false;
  }
  return true;
}

async function forwardProxy(
  res: ServerResponse,
  deps: NativeOwnerSendDashboardApiDeps,
  larkAppId: string,
  daemonPath: string,
  init: RequestInit,
  timeoutMs: number,
  uncertainOnTransportFailure = false,
): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('proxy_timeout', 'TimeoutError')), timeoutMs);
  timer.unref?.();
  try {
    const upstream = await deps.proxyToDaemon(larkAppId, daemonPath, {
      ...init,
      signal: controller.signal,
    });
    const text = await upstream.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      writeJson(res, 502, {
        ok: false,
        error: 'daemon_invalid_response',
        ...(uncertainOnTransportFailure ? { outcomeUnknown: true, retryHint: 'reuse_confirmation' } : {}),
      });
      return true;
    }
    writeJson(res, upstream.status, parsed);
    return true;
  } catch (error) {
    const isTimeout = controller.signal.aborted
      || (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'));
    writeJson(res, isTimeout ? 504 : 502, {
      ok: false,
      error: isTimeout ? 'daemon_timeout' : 'daemon_unreachable',
      ...(uncertainOnTransportFailure ? { outcomeUnknown: true, retryHint: 'reuse_confirmation' } : {}),
    });
    return true;
  } finally {
    clearTimeout(timer);
  }
}

export async function handleNativeOwnerSendDashboardRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: NativeOwnerSendDashboardApiDeps,
): Promise<boolean> {
  // 1. Per-Bot status / toggle / authorize routes
  const botMatch = url.pathname.match(/^\/api\/bots\/([^/]+)\/native-owner-send(?:\/(status|authorize))?$/);
  if (botMatch) {
    if (!enforceHostAdmin(res, deps.identity)) return true;
    let appId: string;
    try {
      appId = decodeURIComponent(botMatch[1]!).trim();
    } catch {
      writeJson(res, 400, { ok: false, error: 'invalid_app_id' });
      return true;
    }
    if (!APP_ID_RE.test(appId)) {
      writeJson(res, 400, { ok: false, error: 'invalid_app_id' });
      return true;
    }
    const subAction = botMatch[2];

    // GET /api/bots/:appId/native-owner-send/status
    if (subAction === 'status') {
      if (req.method !== 'GET') {
        writeJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return true;
      }
      if (!enforceReadOrigin(req, res)) return true;
      const refresh = url.searchParams.get('refresh') === '1';
      if (deps.hasOnlineDaemon(appId)) {
        return forwardProxy(
          res,
          deps,
          appId,
          `/api/bot-native-owner-send/status${refresh ? '?refresh=1' : ''}`,
          { method: 'GET' },
          PROXY_STATUS_TIMEOUT_MS,
        );
      }
      const bot = deps.loadBot(appId);
      if (!bot || bot.apiOnly === true) {
        writeJson(res, 404, { ok: false, error: 'bot_not_found' });
        return true;
      }
      const coordinator = deps.probeCoordinator ?? new NativeOwnerSendProbeCoordinator({
        readGlobalConfig: () => deps.readGlobalConfig(),
        ...deps.probeDeps,
      });
      const owner = (deps.resolveOfflineOwner ?? defaultResolveOfflineOwner)(bot);
      const probe = await coordinator.probe({ bot, owner, refresh });
      writeJson(res, 200, { ok: true, probe, offline: true });
      return true;
    }

    // POST /api/bots/:appId/native-owner-send/authorize
    if (subAction === 'authorize') {
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return true;
      }
      if (!enforceWriteCsrf(req, res, deps.identity, deps.csrfTokens)) return true;
      if (deps.hasOnlineDaemon(appId)) {
        return forwardProxy(
          res,
          deps,
          appId,
          '/api/bot-native-owner-send/authorize',
          { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
          PROXY_STATUS_TIMEOUT_MS,
        );
      }
      const bot = deps.loadBot(appId);
      if (!bot || bot.apiOnly === true) {
        writeJson(res, 404, { ok: false, error: 'bot_not_found' });
        return true;
      }
      const owner = (deps.resolveOfflineOwner ?? defaultResolveOfflineOwner)(bot);
      if (owner.state !== 'resolved' || !owner.openId) {
        writeJson(res, 400, {
          ok: false,
          error: owner.state === 'ambiguous' ? 'owner_ambiguous' : 'owner_unresolved',
        });
        return true;
      }
      try {
        (deps.syncHosted ?? syncHostedOAuthTransport)(bot);
        const authorization = (deps.authorize ?? generateAuthUrl)(
          bot.larkAppId,
          bot.larkAppSecret,
          normalizeBrand(bot.brand),
          [...SEND_AS_USER_OAUTH_SCOPES],
          owner.openId,
          bot.openApiBaseUrl,
          bot.clientAssertion,
          { includeDefaultScopes: false },
        );
        writeJson(res, 200, {
          ok: true,
          authUrl: authorization.authUrl,
          expiresAt: authorization.expiresAt,
          requestedScopes: extractAuthUrlScopes(authorization.authUrl, SEND_AS_USER_OAUTH_SCOPES),
        });
      } catch {
        writeJson(res, 502, { ok: false, error: 'native_owner_send_authorization_unavailable' });
      }
      return true;
    }

    // PUT /api/bots/:appId/native-owner-send
    if (req.method !== 'PUT') {
      writeJson(res, 405, { ok: false, error: 'method_not_allowed' });
      return true;
    }
    if (!enforceWriteCsrf(req, res, deps.identity, deps.csrfTokens)) return true;
    let rawBody: unknown;
    try {
      rawBody = await deps.readJsonBody(req, MAX_BOT_BODY_BYTES);
    } catch (error) {
      writeJson(res, deps.isBodyTooLarge?.(error) ? 413 : 400, {
        ok: false,
        error: deps.isBodyTooLarge?.(error) ? 'body_too_large' : 'bad_json',
      });
      return true;
    }
    const parsed = parseNativeOwnerSendToggleBody(rawBody);
    if (!parsed.ok) {
      writeJson(res, 400, { ok: false, error: parsed.error });
      return true;
    }
    if (deps.hasOnlineDaemon(appId)) {
      return forwardProxy(
        res,
        deps,
        appId,
        '/api/bot-native-owner-send',
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enabled: parsed.enabled }),
        },
        PROXY_STATUS_TIMEOUT_MS,
      );
    }
    const bot = deps.loadBot(appId);
    if (!bot || bot.apiOnly === true) {
      writeJson(res, 404, { ok: false, error: 'bot_not_found' });
      return true;
    }
    const saved = await (deps.persistOfflineToggle ?? setBotNativeOwnerSendEnabled)(appId, parsed.enabled);
    if (!saved.ok) {
      writeJson(res, 400, { ok: false, error: saved.reason });
      return true;
    }
    deps.probeCoordinator?.invalidate(appId);
    writeJson(res, 200, {
      ok: true,
      nativeOwnerSendEnabled: saved.nativeOwnerSendEnabled,
      offline: true,
    });
    return true;
  }

  // 2. Session-history native owner-send context / preview / confirm / ack routes
  const sessionMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/native-owner-send\/(context|preview|confirm|ack)$/);
  if (sessionMatch) {
    let sessionId: string;
    try {
      sessionId = decodeURIComponent(sessionMatch[1]!);
    } catch {
      writeJson(res, 400, { ok: false, error: 'invalid_session_id' });
      return true;
    }
    if (!isValidNativeOwnerSendSessionId(sessionId)) {
      writeJson(res, 400, { ok: false, error: 'invalid_session_id' });
      return true;
    }
    const action = sessionMatch[2] as 'context' | 'preview' | 'confirm' | 'ack';
    if (!enforceHostAdmin(res, deps.identity)) return true;

    if (action === 'context' || action === 'ack') {
      if (req.method !== 'GET') {
        writeJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return true;
      }
      if (!enforceReadOrigin(req, res)) return true;
      if (action === 'ack') {
        const messageId = url.searchParams.get('messageId')?.trim() ?? '';
        if (!MESSAGE_ID_RE.test(messageId)) {
          writeJson(res, 400, { ok: false, error: 'invalid_message_id' });
          return true;
        }
      }
      const ownerAppId = deps.ownerOfSession(sessionId);
      if (!ownerAppId) {
        writeJson(res, 404, { ok: false, error: 'unknown_session' });
        return true;
      }
      return forwardProxy(
        res,
        deps,
        ownerAppId,
        `/api/sessions/${encodeURIComponent(sessionId)}/native-owner-send/${action}${url.search}`,
        { method: 'GET' },
        PROXY_STATUS_TIMEOUT_MS,
      );
    }

    // POST preview or confirm
    if (req.method !== 'POST') {
      writeJson(res, 405, { ok: false, error: 'method_not_allowed' });
      return true;
    }
    if (!enforceWriteCsrf(req, res, deps.identity, deps.csrfTokens)) return true;
    const maxBytes = action === 'preview' ? MAX_PREVIEW_BODY_BYTES : MAX_CONFIRM_BODY_BYTES;
    let rawBody: unknown;
    try {
      rawBody = await deps.readJsonBody(req, maxBytes);
    } catch (error) {
      writeJson(res, deps.isBodyTooLarge?.(error) ? 413 : 400, {
        ok: false,
        error: deps.isBodyTooLarge?.(error) ? 'body_too_large' : 'bad_json',
      });
      return true;
    }
    // Fail fast at the Dashboard edge on target override attempts or malformed payloads.
    let validatedBody: unknown;
    try {
      validatedBody = action === 'preview'
        ? parseNativeOwnerSendPreviewBody(rawBody)
        : parseNativeOwnerSendConfirmBody(rawBody);
    } catch (error) {
      if (error instanceof NativeOwnerSendError) {
        writeJson(res, error.status, { ok: false, error: error.code, ...error.details });
        return true;
      }
      writeJson(res, 400, { ok: false, error: 'invalid_body' });
      return true;
    }
    const ownerAppId = deps.ownerOfSession(sessionId);
    if (!ownerAppId) {
      writeJson(res, 404, { ok: false, error: 'unknown_session' });
      return true;
    }
    return forwardProxy(
      res,
      deps,
      ownerAppId,
      `/api/sessions/${encodeURIComponent(sessionId)}/native-owner-send/${action}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(validatedBody),
      },
      action === 'confirm' ? PROXY_SEND_TIMEOUT_MS : PROXY_STATUS_TIMEOUT_MS,
      action === 'confirm',
    );
  }

  return false;
}
