import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  HOSTED_BOT_APPLY_ENROLLMENT_PATH,
  HostedEnrollmentError,
  parseHostedBotEnrollmentRequest,
  type HostedBotEnrollmentRequest,
  type HostedBotEnrollmentResult,
} from '../im/lark/hosted/hosted-enrollment.js';
import { verifyHostedEnrollmentAssertion } from '../im/lark/hosted/hosted-enrollment-assertion.js';
import { HOSTED_LARK_IDENTITY_HEADER } from '../im/lark/hosted/hosted-delivery.js';
import { hostedLarkIdentityKeysFor } from '../platform/hosted-lark-identity.js';
import { platformTunnelIdentityForPeer } from '../platform/tunnel-peers.js';

const BODY_LIMIT = 64 * 1024;

export interface HostedEnrollmentRouteDeps {
  apply(request: HostedBotEnrollmentRequest): Promise<HostedBotEnrollmentResult>;
  now?: () => Date;
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function writeError(res: ServerResponse, error: unknown): void {
  if (error instanceof HostedEnrollmentError) {
    writeJson(res, error.statusCode, {
      ok: false,
      error: error.code,
      message: error.message,
      ...(error.previousPlatformUrl ? { previousPlatformUrl: error.previousPlatformUrl } : {}),
    });
    return;
  }
  writeJson(res, 500, { ok: false, error: 'hosted_enrollment_failed' });
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const contentType = req.headers['content-type'];
  if (typeof contentType !== 'string' || contentType.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    throw new HostedEnrollmentError('invalid_enrollment_request', '托管接入要求 application/json');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk);
    total += bytes.length;
    if (total > BODY_LIMIT) {
      throw new HostedEnrollmentError('invalid_enrollment_request', '托管接入请求体过大', 413);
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
    if (request.platformUrl !== peer.platformUrl) {
      throw new HostedEnrollmentError('platform_not_bound', '托管请求平台与已认证隧道不一致', 403);
    }
    const assertion = req.headers[HOSTED_LARK_IDENTITY_HEADER];
    if (typeof assertion !== 'string') {
      throw new HostedEnrollmentError('invalid_enrollment_request', '缺少托管接入平台签名', 401);
    }
    const identity = { machineId: peer.machineId, platformUrl: peer.platformUrl };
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
