import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  HOSTED_BOT_APPLY_ENROLLMENT_PATH,
  HostedEnrollmentError,
  parseHostedBotEnrollmentRequest,
  parseHostedBotRevertDirectRequest,
  type HostedBotEnrollmentRequest,
  type HostedBotEnrollmentResult,
  type HostedBotRevertDirectRequest,
  type HostedBotRevertDirectResult,
} from '../im/lark/hosted/hosted-enrollment.js';
import { verifyHostedEnrollmentAssertion } from '../im/lark/hosted/hosted-enrollment-assertion.js';
import { HOSTED_LARK_IDENTITY_HEADER } from '../im/lark/hosted/hosted-delivery.js';
import { hostedLarkIdentityKeysFor } from '../platform/hosted-lark-identity.js';
import { platformTunnelIdentityForPeer } from '../platform/tunnel-peers.js';
import { resolveHostedAliasRequestAuthority } from './request-identity.js';

const BODY_LIMIT = 64 * 1024;

export interface HostedEnrollmentRouteDeps {
  apply(request: HostedBotEnrollmentRequest): Promise<HostedBotEnrollmentResult>;
  now?: () => Date;
}

export interface HostedRevertDirectRouteDeps {
  revert(request: HostedBotRevertDirectRequest): Promise<HostedBotRevertDirectResult>;
  hostAdmin: boolean;
  csrfValid: () => boolean;
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function writeError(res: ServerResponse, error: unknown, fallback = 'hosted_enrollment_failed'): void {
  if (error instanceof HostedEnrollmentError) {
    writeJson(res, error.statusCode, {
      ok: false,
      error: error.code,
      message: error.message,
      ...(error.previousPlatformUrl ? { previousPlatformUrl: error.previousPlatformUrl } : {}),
    });
    return;
  }
  writeJson(res, 500, { ok: false, error: fallback });
}

async function readBody(req: IncomingMessage, action = '托管接入'): Promise<Buffer> {
  const contentType = req.headers['content-type'];
  if (typeof contentType !== 'string' || contentType.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    throw new HostedEnrollmentError('invalid_enrollment_request', `${action}要求 application/json`);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk);
    total += bytes.length;
    if (total > BODY_LIMIT) {
      throw new HostedEnrollmentError('invalid_enrollment_request', `${action}请求体过大`, 413);
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

async function parseBody(req: IncomingMessage): Promise<{ body: Buffer; request: HostedBotEnrollmentRequest }> {
  const body = await readBody(req);
  let decoded: unknown;
  try { decoded = JSON.parse(body.toString('utf8')); } catch {
    throw new HostedEnrollmentError('invalid_enrollment_request', '托管接入请求不是有效 JSON');
  }
  return { body, request: parseHostedBotEnrollmentRequest(decoded) };
}

/** Platform tunnel path. No peer means not handled, so a local admin request can continue to the cookie/CSRF gate. */
export async function handlePlatformHostedEnrollmentRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: HostedEnrollmentRouteDeps,
): Promise<boolean> {
  if (url.pathname !== HOSTED_BOT_APPLY_ENROLLMENT_PATH) return false;
  const peer = platformTunnelIdentityForPeer(req.socket);
  if (!peer) return false;
  if (req.method !== 'POST') {
    writeJson(res, 405, { ok: false, error: 'hosted_enrollment_requires_post' });
    return true;
  }
  if (!peer.platformUrl) {
    writeJson(res, 403, { ok: false, error: 'platform_tunnel_required' });
    return true;
  }
  try {
    const { body, request } = await parseBody(req);
    const peerPlatformUrls = peer.platformUrls ?? [peer.platformUrl];
    if (!peerPlatformUrls.includes(request.platformUrl)) {
      throw new HostedEnrollmentError('platform_not_bound', '托管请求平台与已认证隧道不一致', 403);
    }
    const authority = resolveHostedAliasRequestAuthority(peer, request.platformUrl);
    if (!authority.trusted || authority.binding?.platformUrl !== request.platformUrl) {
      throw new HostedEnrollmentError('platform_not_bound', '托管目标平台绑定已失效或更换代际', 403);
    }
    const assertion = req.headers[HOSTED_LARK_IDENTITY_HEADER];
    if (typeof assertion !== 'string') {
      throw new HostedEnrollmentError('invalid_enrollment_request', '缺少托管接入平台签名', 401);
    }
    const identity = { machineId: peer.machineId, platformUrl: request.platformUrl };
    let verified = false;
    for (const identityKey of hostedLarkIdentityKeysFor(identity)) {
      try {
        verifyHostedEnrollmentAssertion({
          token: assertion, identityKey, expectedMachineId: peer.machineId,
          body, request, now: deps.now?.(),
        });
        verified = true;
        break;
      } catch { /* try the other currently registered key */ }
    }
    if (!verified) {
      throw new HostedEnrollmentError('invalid_enrollment_request', '托管接入平台签名无效', 401);
    }
    writeJson(res, 200, await deps.apply(request));
  } catch (error) {
    writeError(res, error);
  }
  return true;
}

/** Local browser/CLI-management path. Only the legacy host administrator may apply credentials. */
export async function handleLocalHostedEnrollmentRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: HostedEnrollmentRouteDeps & { hostAdmin: boolean; csrfValid: () => boolean },
): Promise<boolean> {
  if (url.pathname !== HOSTED_BOT_APPLY_ENROLLMENT_PATH) return false;
  if (req.method !== 'POST') {
    writeJson(res, 405, { ok: false, error: 'hosted_enrollment_requires_post' });
    return true;
  }
  if (!deps.hostAdmin) {
    writeJson(res, 403, { ok: false, error: 'hosted_enrollment_admin_required' });
    return true;
  }
  if (!deps.csrfValid()) return true;
  try {
    const { request } = await parseBody(req);
    writeJson(res, 200, await deps.apply(request));
  } catch (error) {
    writeError(res, error);
  }
  return true;
}

/** Local-only recovery path. Platform-tunnel callers never receive this route. */
export async function handleLocalHostedRevertDirectRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: HostedRevertDirectRouteDeps,
): Promise<boolean> {
  const match = url.pathname.match(/^\/api\/bots\/([^/]+)\/revert-direct$/);
  if (!match) return false;
  if (req.method !== 'POST') {
    writeJson(res, 405, { ok: false, error: 'hosted_revert_requires_post' });
    return true;
  }
  if (!deps.hostAdmin) {
    writeJson(res, 403, { ok: false, error: 'hosted_revert_admin_required' });
    return true;
  }
  if (!deps.csrfValid()) return true;
  try {
    let appId: string;
    try { appId = decodeURIComponent(match[1]!); } catch {
      throw new HostedEnrollmentError('invalid_enrollment_request', 'appId 格式无效');
    }
    const body = await readBody(req, '切回直连');
    let decoded: unknown;
    try { decoded = JSON.parse(body.toString('utf8')); } catch {
      throw new HostedEnrollmentError('invalid_enrollment_request', '切回直连请求不是有效 JSON');
    }
    if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
      const bodyAppId = (decoded as Record<string, unknown>).appId;
      if (bodyAppId !== undefined && bodyAppId !== appId) {
        throw new HostedEnrollmentError('invalid_enrollment_request', '请求体 appId 与路由不一致');
      }
    }
    const request = parseHostedBotRevertDirectRequest({
      ...(decoded as Record<string, unknown>),
      appId,
    });
    writeJson(res, 200, await deps.revert(request));
  } catch (error) {
    writeError(res, error, 'hosted_revert_failed');
  }
  return true;
}
