import type { IncomingMessage, ServerResponse } from 'node:http';
import type { BotConfig } from '../bot-registry.js';
import {
  HOSTED_LARK_CARD_EVENT_TYPE,
  HOSTED_LARK_DELIVERY_IPC_PATH,
  HOSTED_LARK_DELIVERY_PATH,
  HOSTED_LARK_IDENTITY_HEADER,
  HOSTED_LARK_TURN_PROOF_INVALID_HEADER,
  HostedLarkDeliveryError,
  hostedCardResponse,
  parseHostedLarkEnvelope,
  verifyHostedLarkDelivery,
} from '../im/lark/hosted/hosted-delivery.js';
import { hostedLarkIdentityKeysFor, hostedTurnProofKeysFor } from '../platform/hosted-lark-identity.js';
import { inspectHostedTurnProof, verifyHostedTurnProof } from '../im/lark/hosted/turn-proof.js';
import { platformTunnelIdentityForPeer } from '../platform/tunnel-peers.js';
import { resolveHostedAliasRequestAuthority } from './request-identity.js';

const HOSTED_LARK_BODY_LIMIT = 17 << 20;
const HOSTED_RETRY_AFTER_MS = 500;

export interface HostedLarkRouteDeps {
  getDaemon(appId: string): { ipcPort: number } | undefined;
  getBotConfig(appId: string): BotConfig | undefined;
  proxyToDaemon(appId: string, daemonPath: string, init: RequestInit): Promise<Response>;
  now?: () => Date;
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

function retryBody(error: string): { status: 'retry'; error: string; retryAfterMs: number } {
  return { status: 'retry', error, retryAfterMs: HOSTED_RETRY_AFTER_MS };
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk);
    total += bytes.length;
    if (total > HOSTED_LARK_BODY_LIMIT) {
      throw new HostedLarkDeliveryError('hosted_delivery_body_too_large', 403, 'hosted_delivery_body_too_large');
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? undefined : value;
}

function daemonUnavailable(res: ServerResponse): void {
  writeJson(res, 503, retryBody('hosted_machine_offline'));
}

export async function handleHostedLarkRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: HostedLarkRouteDeps,
): Promise<boolean> {
  if (url.pathname !== HOSTED_LARK_DELIVERY_PATH) return false;
  if (req.method !== 'POST') {
    res.writeHead(405, { allow: 'POST', 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ error: 'hosted_delivery_requires_post' }));
    return true;
  }
  const peer = platformTunnelIdentityForPeer(req.socket);
  if (!peer) {
    writeJson(res, 403, { error: 'platform_tunnel_required' });
    return true;
  }
  const contentType = header(req, 'content-type')?.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    writeJson(res, 400, { error: 'hosted_delivery_requires_json' });
    return true;
  }
  const assertion = header(req, HOSTED_LARK_IDENTITY_HEADER);
  if (!assertion) {
    writeJson(res, 401, { error: 'invalid_hosted_delivery_assertion' });
    return true;
  }

  let body: Buffer;
  try {
    body = await readBody(req);
  } catch {
    writeJson(res, 413, { error: 'hosted_delivery_body_too_large' });
    return true;
  }
  let unverified: ReturnType<typeof parseHostedLarkEnvelope>;
  try {
    unverified = parseHostedLarkEnvelope(body);
  } catch (error) {
    if (error instanceof HostedLarkDeliveryError) {
      writeJson(res, error.statusCode, { error: error.code });
      return true;
    }
    throw error;
  }
  const { envelope } = unverified;
  const daemon = deps.getDaemon(envelope.appId);
  if (!daemon) {
    daemonUnavailable(res);
    return true;
  }
  let config: BotConfig | undefined;
  try {
    config = deps.getBotConfig(envelope.appId);
  } catch {
    writeJson(res, 503, retryBody('hosted_config_unavailable'));
    return true;
  }
  const transport = config?.larkTransport;
  const peerPlatformUrls = peer.platformUrls ?? (peer.platformUrl ? [peer.platformUrl] : []);
  if (transport?.mode !== 'hosted' || !peerPlatformUrls.includes(transport.platformUrl)) {
    writeJson(res, 409, { status: 'conflict', error: 'hosted_binding_changed' });
    return true;
  }
  if (transport.hostedBotId && transport.hostedBotId !== envelope.hostedBotId) {
    writeJson(res, 409, { status: 'conflict', error: 'hosted_binding_changed' });
    return true;
  }
  const authority = resolveHostedAliasRequestAuthority(peer, transport.platformUrl);
  if (!authority.trusted || authority.binding?.platformUrl !== transport.platformUrl) {
    writeJson(res, 409, { status: 'conflict', error: 'hosted_binding_changed' });
    return true;
  }

  const identity = { machineId: peer.machineId, platformUrl: transport.platformUrl };
  const identityKeys = hostedLarkIdentityKeysFor(identity);
  if (identityKeys.length === 0) {
    writeJson(res, 403, { error: 'hosted_identity_key_unavailable' });
    return true;
  }
  let verified = false;
  let lastError: HostedLarkDeliveryError | undefined;
  for (const identityKey of identityKeys) {
    try {
      verifyHostedLarkDelivery({
        token: assertion,
        identityKey,
        expectedMachineId: peer.machineId,
        body,
        now: deps.now?.(),
      });
      verified = true;
      break;
    } catch (error) {
      if (error instanceof HostedLarkDeliveryError) lastError = error;
      else throw error;
    }
  }
  if (!verified) {
    writeJson(res, lastError?.statusCode ?? 401, { error: lastError?.code ?? 'invalid_hosted_delivery_assertion' });
    return true;
  }

  let turnProofValid = true;
  if (envelope.turnProof && envelope.turnGrantId) {
    turnProofValid = false;
    try {
      const { keyId } = inspectHostedTurnProof(envelope.turnProof);
      for (const publicKey of hostedTurnProofKeysFor(identity)) {
        try {
          verifyHostedTurnProof(envelope.turnProof, [{ keyId, publicKey: Buffer.from(publicKey, 'base64url') }], {
            now: () => Math.floor((deps.now?.() ?? new Date()).getTime() / 1000),
            binding: {
              platformId: envelope.platformId,
              machineId: peer.machineId,
              appId: envelope.appId,
              hostedBotId: envelope.hostedBotId,
              hostedGeneration: envelope.generation,
              hostedIncarnation: envelope.incarnation,
              ...(envelope.eventId ? { eventId: envelope.eventId } : {}),
              eventType: envelope.eventType,
              ...(envelope.messageId ? { messageId: envelope.messageId } : {}),
              bodySha256: envelope.bodySha256,
              turnGrantId: envelope.turnGrantId,
            },
          });
          turnProofValid = true;
          break;
        } catch { /* try the other currently registered key */ }
      }
    } catch { /* malformed source loses credential authority only */ }
  }

  let upstream: Response;
  try {
    // The platform identity is intentionally not forwarded. The daemon trusts
    // only the host-HMAC IPC hop and revalidates the raw envelope and target.
    upstream = await deps.proxyToDaemon(envelope.appId, HOSTED_LARK_DELIVERY_IPC_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json',
        ...(!turnProofValid ? { [HOSTED_LARK_TURN_PROOF_INVALID_HEADER]: '1' } : {}) },
      body: body as unknown as BodyInit,
    });
  } catch {
    daemonUnavailable(res);
    return true;
  }
  if (upstream.status === 404) {
    writeJson(res, 503, retryBody('hosted_capability_missing'));
    return true;
  }
  const text = await upstream.text();
  let decoded: unknown;
  try {
    decoded = JSON.parse(text);
  } catch {
    writeJson(res, 503, retryBody('hosted_daemon_invalid_response'));
    return true;
  }
  if (upstream.status === 200 && envelope.eventType === HOSTED_LARK_CARD_EVENT_TYPE) {
    const response = decoded && typeof decoded === 'object' && !Array.isArray(decoded)
      ? (decoded as Record<string, unknown>).response
      : undefined;
    writeJson(res, 200, { status: 'accepted', response: hostedCardResponse(response) });
    return true;
  }
  writeJson(res, upstream.status, decoded);
  return true;
}
