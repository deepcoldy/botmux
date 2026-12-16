import { type VerifiedWebhookUser, isWebhookChatScope } from '../platform/webhook-user.js';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import type { ConnectorAgent } from '../core/agent-template-selector.js';
import { isTcpPort, requestLiteralIp } from '../core/loopback-target.js';
import type { TriggerDispatchLogContext } from '../dashboard/trigger-api.js';
import {
  hasTriggerHostOption,
  hasTriggerIdentityClaim,
  isRecord,
  validateTriggerRequest,
  type TriggerRequest,
  type TriggerResponse,
} from './trigger-types.js';
import { normalizeReplicaId } from './durable-replica-pool.js';

export const PEER_FORWARD_PROTOCOL_VERSION = '1' as const;
export const PEER_FORWARD_DOMAIN = 'botmux.peer.v1' as const;
export const PEER_FORWARD_RESPONSE_DOMAIN = 'botmux.peer.res.v1' as const;
export const PEER_TRIGGER_PATH = '/__peer/trigger' as const;
export const PEER_TRIGGER_RESULT_PATH = '/__peer/trigger-result' as const;
export const PEER_FORWARD_HOP_HEADER = 'x-botmux-peer-forward-hop' as const;
export const PEER_FORWARD_RESPONSE_SIG_HEADER = 'x-botmux-peer-res-sig' as const;
export const PEER_FORWARD_EXECUTED_REPLICA_HEADER = 'x-botmux-executed-replica' as const;
export const PEER_FORWARD_FORWARDED_HEADER = 'x-botmux-peer-forwarded' as const;

export const PEER_FORWARD_TS_WINDOW_MS = 30_000;
export const PEER_FORWARD_NONCE_TTL_MS = 120_000;
export const PEER_FORWARD_NONCE_MAX_ENTRIES = 10_000;
export const PEER_FORWARD_MAX_BODY_BYTES = 512 * 1024;
export const PEER_FORWARD_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const PEER_FORWARD_DEFAULT_TIMEOUT_MS = 35_000;
/** Daemon waitForFinalOutput defaults to 120s; keep 15s network headroom so
 *  default synchronous triggers never time out prematurely across a peer hop. */
export const PEER_FORWARD_DEFAULT_SYNC_WAIT_TIMEOUT_MS = 135_000;
export const PEER_FORWARD_TIMEOUT_HEADROOM_MS = 15_000;
export const PEER_FORWARD_MAX_TIMEOUT_MS = 330_000;

const SAFE_NONCE_RE = /^[A-Za-z0-9_-]{8,128}$/;
const PRE_CONNECT_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EADDRNOTAVAIL',
]);

export interface PeerClockLike {
  now(): number;
}

export const realPeerClock: PeerClockLike = { now: () => Date.now() };

export interface PeerNonceCache {
  has(nonce: string): boolean;
  add(nonce: string, expiresAt: number): void;
  size(): number;
}

/**
 * Bounded in-memory nonce replay cache with lazy expiry sweep and FIFO cap.
 * Nonces are inserted ONLY after HMAC verification succeeds so unauthenticated
 * traffic cannot evict legitimate entries.
 */
export function createPeerNonceCache(options?: {
  clock?: PeerClockLike;
  maxEntries?: number;
}): PeerNonceCache {
  const clock = options?.clock ?? realPeerClock;
  const maxEntries = options?.maxEntries ?? PEER_FORWARD_NONCE_MAX_ENTRIES;
  const entries = new Map<string, number>();

  const gc = (now: number): void => {
    for (const [nonce, expiresAt] of entries) {
      if (expiresAt <= now) entries.delete(nonce);
    }
  };

  return {
    has(nonce: string): boolean {
      gc(clock.now());
      return entries.has(nonce);
    },
    add(nonce: string, expiresAt: number): void {
      gc(clock.now());
      if (entries.has(nonce)) entries.delete(nonce);
      while (entries.size >= maxEntries) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        entries.delete(oldestKey);
      }
      entries.set(nonce, expiresAt);
    },
    size(): number {
      gc(clock.now());
      return entries.size;
    },
  };
}

export interface PeerForwardSignInput {
  secret: string;
  method: string;
  path: string;
  sourceReplicaId: string;
  targetReplicaId: string;
  ts: string;
  nonce: string;
  hop: string;
  bodyRaw: string;
}

export function signPeerForwardRequest(input: PeerForwardSignInput): { wire: string; raw: Buffer } {
  const bodyHashHex = createHash('sha256').update(input.bodyRaw, 'utf8').digest('hex');
  const material = [
    PEER_FORWARD_DOMAIN,
    input.method.toUpperCase(),
    input.path,
    input.sourceReplicaId,
    input.targetReplicaId,
    input.ts,
    input.nonce,
    input.hop,
    bodyHashHex,
  ].join('\n');
  const raw = createHmac('sha256', input.secret).update(material).digest();
  return { wire: raw.toString('base64url'), raw };
}

export interface PeerForwardResponseSignInput {
  secret: string;
  method: string;
  path: string;
  sourceReplicaId: string;
  targetReplicaId: string;
  requestNonce: string;
  status: number;
  bodyRaw: string;
}

/**
 * Compute domain-separated HMAC-SHA256 over a peer response, binding it to the
 * exact request nonce, route, endpoints, HTTP status, and raw response bytes.
 * Prevents an active MitM from forging a `503 replica_draining` refusal after
 * the real peer already executed the request.
 */
export function signPeerForwardResponse(input: PeerForwardResponseSignInput): { wire: string; raw: Buffer } {
  const bodyHashHex = createHash('sha256').update(input.bodyRaw, 'utf8').digest('hex');
  const material = [
    PEER_FORWARD_RESPONSE_DOMAIN,
    input.method.toUpperCase(),
    input.path,
    input.sourceReplicaId,
    input.targetReplicaId,
    input.requestNonce,
    String(input.status),
    bodyHashHex,
  ].join('\n');
  const raw = createHmac('sha256', input.secret).update(material).digest();
  return { wire: raw.toString('base64url'), raw };
}

function checkPeerSig(wireSig: string, expectedRaw: Buffer): boolean {
  let provided: Buffer;
  try {
    provided = Buffer.from(wireSig, 'base64url');
  } catch {
    return false;
  }
  if (provided.length !== expectedRaw.length) return false;
  return timingSafeEqual(provided, expectedRaw);
}

function headerStr(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return typeof v === 'string' ? v : undefined;
}

async function readBodyRawWithLimit(
  req: IncomingMessage,
  maxBytes: number,
): Promise<string | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) return null;
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export type PeerVerifyRejection =
  | 'missing_header'
  | 'unsupported_version'
  | 'invalid_hop'
  | 'invalid_replica_id'
  | 'target_mismatch'
  | 'self_forward_forbidden'
  | 'ts_malformed'
  | 'ts_window'
  | 'bad_nonce'
  | 'body_too_large'
  | 'sig_mismatch'
  | 'replay';

export type PeerVerifyResult =
  | {
      ok: true;
      sourceReplicaId: string;
      targetReplicaId: string;
      nonce: string;
      bodyRaw: string;
    }
  | {
      ok: false;
      reason: PeerVerifyRejection;
      httpStatus: number;
    };

export async function verifyPeerTriggerForwardRequest(
  req: IncomingMessage,
  options: {
    secret: string;
    localReplicaId: string;
    nonceCache: PeerNonceCache;
    expectedPath?: string;
    clock?: PeerClockLike;
    maxBodyBytes?: number;
  },
): Promise<PeerVerifyResult> {
  const clock = options.clock ?? realPeerClock;
  const maxBodyBytes = options.maxBodyBytes ?? PEER_FORWARD_MAX_BODY_BYTES;
  const expectedPath = options.expectedPath ?? PEER_TRIGGER_PATH;

  const version = headerStr(req, 'x-botmux-peer-version');
  const rawSource = headerStr(req, 'x-botmux-peer-source');
  const rawTarget = headerStr(req, 'x-botmux-peer-target');
  const ts = headerStr(req, 'x-botmux-peer-ts');
  const nonce = headerStr(req, 'x-botmux-peer-nonce');
  const sig = headerStr(req, 'x-botmux-peer-sig');
  const hop = headerStr(req, PEER_FORWARD_HOP_HEADER);

  if (!version || !rawSource || !rawTarget || !ts || !nonce || !sig || !hop) {
    return { ok: false, reason: 'missing_header', httpStatus: 400 };
  }
  if (version !== PEER_FORWARD_PROTOCOL_VERSION) {
    return { ok: false, reason: 'unsupported_version', httpStatus: 400 };
  }
  if (hop !== '1') {
    return { ok: false, reason: 'invalid_hop', httpStatus: 400 };
  }

  let sourceReplicaId: string;
  let targetReplicaId: string;
  try {
    sourceReplicaId = normalizeReplicaId(rawSource);
    targetReplicaId = normalizeReplicaId(rawTarget);
  } catch {
    return { ok: false, reason: 'invalid_replica_id', httpStatus: 400 };
  }

  if (targetReplicaId !== options.localReplicaId) {
    return { ok: false, reason: 'target_mismatch', httpStatus: 403 };
  }
  if (sourceReplicaId === options.localReplicaId) {
    return { ok: false, reason: 'self_forward_forbidden', httpStatus: 400 };
  }

  const tsMs = Number(ts);
  if (!Number.isFinite(tsMs) || !Number.isInteger(tsMs)) {
    return { ok: false, reason: 'ts_malformed', httpStatus: 401 };
  }
  const now = clock.now();
  if (Math.abs(now - tsMs) > PEER_FORWARD_TS_WINDOW_MS) {
    return { ok: false, reason: 'ts_window', httpStatus: 401 };
  }

  if (!SAFE_NONCE_RE.test(nonce)) {
    return { ok: false, reason: 'bad_nonce', httpStatus: 400 };
  }

  const bodyRaw = await readBodyRawWithLimit(req, maxBodyBytes);
  if (bodyRaw === null) {
    return { ok: false, reason: 'body_too_large', httpStatus: 413 };
  }

  const expected = signPeerForwardRequest({
    secret: options.secret,
    method: req.method ?? 'POST',
    path: expectedPath,
    sourceReplicaId,
    targetReplicaId,
    ts,
    nonce,
    hop,
    bodyRaw,
  });
  if (!checkPeerSig(sig, expected.raw)) {
    return { ok: false, reason: 'sig_mismatch', httpStatus: 401 };
  }

  const nonceKey = `${sourceReplicaId}:${nonce}`;
  if (options.nonceCache.has(nonceKey)) {
    return { ok: false, reason: 'replay', httpStatus: 401 };
  }
  options.nonceCache.add(nonceKey, now + PEER_FORWARD_NONCE_TTL_MS);

  return { ok: true, sourceReplicaId, targetReplicaId, nonce, bodyRaw };
}

export interface PeerTriggerForwardPayload {
  version: 1 | 2;
  type: 'botmux.peer.trigger';
  request: TriggerRequest;
  allowOwnerActor: boolean;
  webhookUser?: VerifiedWebhookUser;
  connectorAgent?: ConnectorAgent;
  /** Signed proof that the webhook edge confined options.workingDir to the connector root. */
  webhookWorkingDir?: boolean;
  logContext?: TriggerDispatchLogContext;
}

export function parsePeerTriggerForwardPayload(raw: unknown): PeerTriggerForwardPayload | undefined {
  if (!isRecord(raw)) return undefined;
  if ((raw.version !== 1 && raw.version !== 2) || raw.type !== 'botmux.peer.trigger') return undefined;
  if (typeof raw.allowOwnerActor !== 'boolean') return undefined;
  if (raw.webhookWorkingDir !== undefined && typeof raw.webhookWorkingDir !== 'boolean') return undefined;
  if (!isRecord(raw.request)) return undefined;

  let webhookUser: VerifiedWebhookUser | undefined;
  if (raw.webhookUser !== undefined) {
    if (!isRecord(raw.webhookUser) || typeof raw.webhookUser.email !== 'string' || !raw.webhookUser.email.trim()) {
      return undefined;
    }
    if (raw.webhookUser.credentialProof !== undefined && typeof raw.webhookUser.credentialProof !== 'string') {
      return undefined;
    }
    if (raw.webhookUser.chatScope !== undefined && !isWebhookChatScope(raw.webhookUser.chatScope)) return undefined;
    webhookUser = {
      email: raw.webhookUser.email,
      ...(raw.webhookUser.chatScope !== undefined ? { chatScope: raw.webhookUser.chatScope } : {}),
      ...(raw.webhookUser.credentialProof !== undefined ? { credentialProof: raw.webhookUser.credentialProof } : {}),
    };
  }

  let logContext: TriggerDispatchLogContext | undefined;
  if (raw.logContext !== undefined) {
    if (!isRecord(raw.logContext)) return undefined;
    logContext = raw.logContext as TriggerDispatchLogContext;
  }

  return {
    version: raw.version,
    type: 'botmux.peer.trigger',
    request: raw.request as unknown as TriggerRequest,
    allowOwnerActor: raw.allowOwnerActor,
    ...(webhookUser ? { webhookUser } : {}),
    ...(raw.connectorAgent !== undefined ? { connectorAgent: raw.connectorAgent as ConnectorAgent } : {}),
    ...(raw.webhookWorkingDir !== undefined ? { webhookWorkingDir: raw.webhookWorkingDir } : {}),
    ...(logContext ? { logContext } : {}),
  };
}

export interface PeerForwardTarget {
  replicaId: string;
  host: string;
  port: number;
}

export type ForwardTriggerToPeerResult =
  | {
      kind: 'responded';
      status: number;
      body: TriggerResponse;
      targetReplicaId: string;
      executedReplicaId?: string;
    }
  | {
      /** Pre-dispatch connection failure (e.g., ECONNREFUSED before socket connected). Safe to failover. */
      kind: 'unreachable';
      targetReplicaId: string;
      code?: string;
      error: string;
    }
  | {
      /** Post-dispatch transport error/timeout/invalid response. Outcome unknown; MUST NOT retry. */
      kind: 'ambiguous';
      targetReplicaId: string;
      timedOut: boolean;
      error: string;
    }
  | {
      kind: 'aborted';
      targetReplicaId: string;
    };

export function computePeerForwardTimeoutMs(request: TriggerRequest, overrideMs?: number): number {
  if (overrideMs !== undefined) {
    return Math.max(1_000, Math.min(PEER_FORWARD_MAX_TIMEOUT_MS, Math.floor(overrideMs)));
  }
  const requestedTimeout = request.options?.timeoutMs;
  if (typeof requestedTimeout === 'number' && Number.isFinite(requestedTimeout) && requestedTimeout > 0) {
    return Math.min(
      PEER_FORWARD_MAX_TIMEOUT_MS,
      Math.max(PEER_FORWARD_DEFAULT_TIMEOUT_MS, Math.floor(requestedTimeout) + PEER_FORWARD_TIMEOUT_HEADROOM_MS),
    );
  }
  if (request.options?.waitForFinalOutput === true) {
    return PEER_FORWARD_DEFAULT_SYNC_WAIT_TIMEOUT_MS;
  }
  return PEER_FORWARD_DEFAULT_TIMEOUT_MS;
}

async function sendSignedPeerPost(input: {
  path: string;
  sourceReplicaId: string;
  target: PeerForwardTarget;
  secret: string;
  bodyRaw: string;
  timeoutMs: number;
  maxResponseBytes: number;
  signal?: AbortSignal;
  clock: PeerClockLike;
}): Promise<
  | {
      kind: 'responded';
      status: number;
      bodyText: string;
      targetReplicaId: string;
      executedReplicaId?: string;
    }
  | {
      kind: 'unreachable';
      targetReplicaId: string;
      code?: string;
      error: string;
    }
  | {
      kind: 'ambiguous';
      targetReplicaId: string;
      timedOut: boolean;
      error: string;
    }
  | {
      kind: 'aborted';
      targetReplicaId: string;
    }
> {
  const sourceReplicaId = normalizeReplicaId(input.sourceReplicaId);
  const targetReplicaId = normalizeReplicaId(input.target.replicaId);
  if (sourceReplicaId === targetReplicaId) {
    return { kind: 'unreachable', targetReplicaId, error: 'self_forward_forbidden' };
  }
  if (isIP(input.target.host) === 0 || !isTcpPort(input.target.port)) {
    return { kind: 'unreachable', targetReplicaId, error: 'invalid_peer_endpoint' };
  }
  if (input.signal?.aborted) {
    return { kind: 'aborted', targetReplicaId };
  }

  const bodyBuf = Buffer.from(input.bodyRaw, 'utf8');
  if (bodyBuf.length > PEER_FORWARD_MAX_BODY_BYTES) {
    return { kind: 'unreachable', targetReplicaId, error: 'peer_payload_too_large' };
  }

  const ts = String(input.clock.now());
  const nonce = randomBytes(16).toString('base64url');
  const hop = '1';
  const sig = signPeerForwardRequest({
    secret: input.secret,
    method: 'POST',
    path: input.path,
    sourceReplicaId,
    targetReplicaId,
    ts,
    nonce,
    hop,
    bodyRaw: input.bodyRaw,
  }).wire;

  return new Promise(resolve => {
    let settled = false;
    let socketConnected = false;
    let upstream: ReturnType<typeof requestLiteralIp> | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (result:
      | { kind: 'responded'; status: number; bodyText: string; targetReplicaId: string; executedReplicaId?: string }
      | { kind: 'unreachable'; targetReplicaId: string; code?: string; error: string }
      | { kind: 'ambiguous'; targetReplicaId: string; timedOut: boolean; error: string }
      | { kind: 'aborted'; targetReplicaId: string },
    ): void => {
      if (settled) return;
      settled = true;
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
      input.signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const onAbort = (): void => {
      upstream?.destroy();
      finish({ kind: 'aborted', targetReplicaId });
    };

    input.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      upstream = requestLiteralIp(
        { host: input.target.host, port: input.target.port },
        {
          method: 'POST',
          path: input.path,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'content-length': String(bodyBuf.length),
            'x-botmux-peer-version': PEER_FORWARD_PROTOCOL_VERSION,
            'x-botmux-peer-source': sourceReplicaId,
            'x-botmux-peer-target': targetReplicaId,
            'x-botmux-peer-ts': ts,
            'x-botmux-peer-nonce': nonce,
            'x-botmux-peer-sig': sig,
            [PEER_FORWARD_HOP_HEADER]: hop,
          },
        },
        res => {
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          let responseEnded = false;
          const status = res.statusCode ?? 502;
          const executedHeader = res.headers[PEER_FORWARD_EXECUTED_REPLICA_HEADER];
          const executedReplicaId = typeof executedHeader === 'string' && executedHeader.trim()
            ? executedHeader.trim()
            : undefined;
          const resSigHeader = res.headers[PEER_FORWARD_RESPONSE_SIG_HEADER];
          const resSig = typeof resSigHeader === 'string' ? resSigHeader : undefined;

          res.on('data', (chunk: Buffer | string) => {
            if (settled) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            totalBytes += buf.length;
            if (totalBytes > input.maxResponseBytes) {
              res.destroy();
              upstream?.destroy();
              finish({
                kind: 'ambiguous',
                targetReplicaId,
                timedOut: false,
                error: 'peer response exceeded size limit',
              });
              return;
            }
            chunks.push(buf);
          });

          res.on('end', () => {
            responseEnded = true;
            if (settled) return;
            const bodyText = Buffer.concat(chunks).toString('utf8');
            // Verify authenticated peer response HMAC BEFORE trusting status or body.
            // Any unsigned or tampered response (including forged 503 replica_draining)
            // MUST be treated as ambiguous so the router never fails over into a duplicate run.
            if (!resSig) {
              finish({
                kind: 'ambiguous',
                targetReplicaId,
                timedOut: false,
                error: `unsigned peer response (${status})`,
              });
              return;
            }
            const expectedResSig = signPeerForwardResponse({
              secret: input.secret,
              method: 'POST',
              path: input.path,
              sourceReplicaId,
              targetReplicaId,
              requestNonce: nonce,
              status,
              bodyRaw: bodyText,
            });
            if (!checkPeerSig(resSig, expectedResSig.raw)) {
              finish({
                kind: 'ambiguous',
                targetReplicaId,
                timedOut: false,
                error: `peer response signature mismatch (${status})`,
              });
              return;
            }
            finish({
              kind: 'responded',
              status,
              bodyText,
              targetReplicaId,
              ...(executedReplicaId ? { executedReplicaId } : {}),
            });
          });

          res.on('close', () => {
            if (!settled && !responseEnded) {
              finish({
                kind: 'ambiguous',
                targetReplicaId,
                timedOut: false,
                error: 'peer response stream closed prematurely',
              });
            }
          });

          res.on('error', err => {
            finish({
              kind: 'ambiguous',
              targetReplicaId,
              timedOut: false,
              error: err.message || 'peer response error',
            });
          });
        },
      );
    } catch (error) {
      finish({
        kind: 'unreachable',
        targetReplicaId,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    upstream.on('socket', socket => {
      if (socket.remoteAddress) {
        socketConnected = true;
      } else {
        socket.once('connect', () => {
          socketConnected = true;
        });
      }
    });

    timeoutTimer = setTimeout(() => {
      upstream?.destroy();
      finish({
        kind: 'ambiguous',
        targetReplicaId,
        timedOut: true,
        error: `peer forward timed out after ${input.timeoutMs}ms`,
      });
    }, input.timeoutMs);
    timeoutTimer.unref?.();

    upstream.on('error', (err: NodeJS.ErrnoException) => {
      if (settled) return;
      if (input.signal?.aborted) {
        finish({ kind: 'aborted', targetReplicaId });
        return;
      }
      const code = typeof err.code === 'string' ? err.code : undefined;
      if (!socketConnected && code && PRE_CONNECT_ERROR_CODES.has(code)) {
        finish({
          kind: 'unreachable',
          targetReplicaId,
          code,
          error: err.message || code,
        });
        return;
      }
      finish({
        kind: 'ambiguous',
        targetReplicaId,
        timedOut: false,
        error: err.message || code || 'peer transport error',
      });
    });

    upstream.end(bodyBuf);
  });
}

/**
 * Forward an already-authenticated TriggerRequest to a peer Dashboard over a
 * literal IP address using mutually signed single-hop HTTP (`POST /__peer/trigger`).
 */
export async function forwardTriggerToPeer(input: {
  sourceReplicaId: string;
  target: PeerForwardTarget;
  secret: string;
  payload: PeerTriggerForwardPayload;
  timeoutMs?: number;
  maxResponseBytes?: number;
  signal?: AbortSignal;
  clock?: PeerClockLike;
}): Promise<ForwardTriggerToPeerResult> {
  const res = await sendSignedPeerPost({
    path: PEER_TRIGGER_PATH,
    sourceReplicaId: input.sourceReplicaId,
    target: input.target,
    secret: input.secret,
    bodyRaw: JSON.stringify(input.payload),
    timeoutMs: computePeerForwardTimeoutMs(input.payload.request, input.timeoutMs),
    maxResponseBytes: input.maxResponseBytes ?? PEER_FORWARD_MAX_RESPONSE_BYTES,
    ...(input.signal ? { signal: input.signal } : {}),
    clock: input.clock ?? realPeerClock,
  });
  if (res.kind !== 'responded') return res;

  let parsed: unknown;
  try {
    parsed = res.bodyText ? JSON.parse(res.bodyText) : undefined;
  } catch {
    return {
      kind: 'ambiguous',
      targetReplicaId: res.targetReplicaId,
      timedOut: false,
      error: `non-json peer response (${res.status})`,
    };
  }
  if (!isRecord(parsed) || typeof parsed.ok !== 'boolean') {
    return {
      kind: 'ambiguous',
      targetReplicaId: res.targetReplicaId,
      timedOut: false,
      error: `malformed peer response (${res.status})`,
    };
  }
  if (input.payload.version === 2 && res.status === 400 && parsed.error === 'invalid peer forward payload') {
    return { kind: 'responded', status: 502, targetReplicaId: res.targetReplicaId,
      body: { ok: false, errorCode: 'daemon_upgrade_required', error: 'Upgrade the target peer to use explicit Agent templates' } };
  }
  return {
    kind: 'responded',
    status: res.status,
    body: parsed as unknown as TriggerResponse,
    targetReplicaId: res.targetReplicaId,
    ...(res.executedReplicaId ? { executedReplicaId: res.executedReplicaId } : {}),
  };
}

export interface PeerTriggerResultQueryPayload {
  version: 1;
  type: 'botmux.peer.trigger-result';
  sessionId: string;
  botId?: string;
  triggerId?: string;
}

export type ForwardTriggerResultQueryResult =
  | { kind: 'responded'; status: number; bodyText: string; targetReplicaId: string; executedReplicaId?: string }
  | { kind: 'unreachable'; targetReplicaId: string; code?: string; error: string }
  | { kind: 'ambiguous'; targetReplicaId: string; timedOut: boolean; error: string }
  | { kind: 'aborted'; targetReplicaId: string };

/**
 * Poll `GET /api/sessions/:sid/trigger-result` from the peer replica that owns
 * an asynchronously forwarded session over mutually signed `POST /__peer/trigger-result`.
 */
export async function forwardTriggerResultQueryToPeer(input: {
  sourceReplicaId: string;
  target: PeerForwardTarget;
  secret: string;
  sessionId: string;
  botId?: string;
  triggerId?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  signal?: AbortSignal;
  clock?: PeerClockLike;
}): Promise<ForwardTriggerResultQueryResult> {
  const payload: PeerTriggerResultQueryPayload = {
    version: 1,
    type: 'botmux.peer.trigger-result',
    sessionId: input.sessionId,
    ...(input.botId ? { botId: input.botId } : {}),
    ...(input.triggerId ? { triggerId: input.triggerId } : {}),
  };
  return sendSignedPeerPost({
    path: PEER_TRIGGER_RESULT_PATH,
    sourceReplicaId: input.sourceReplicaId,
    target: input.target,
    secret: input.secret,
    bodyRaw: JSON.stringify(payload),
    timeoutMs: Math.max(1_000, Math.min(30_000, input.timeoutMs ?? 15_000)),
    maxResponseBytes: input.maxResponseBytes ?? PEER_FORWARD_MAX_RESPONSE_BYTES,
    ...(input.signal ? { signal: input.signal } : {}),
    clock: input.clock ?? realPeerClock,
  });
}

export interface PeerTriggerForwardHandlerDeps {
  enabled: boolean;
  secret?: string;
  localReplicaId: string;
  isShuttingDown: () => boolean;
  isDraining: () => Promise<boolean> | boolean;
  hasLocalLiveSession: (sessionId: string) => boolean;
  dispatchLocal: (
    request: TriggerRequest,
    logContext?: TriggerDispatchLogContext,
    webhookUser?: VerifiedWebhookUser,
    connectorAgent?: ConnectorAgent,
    webhookWorkingDir?: boolean,
  ) => Promise<{ status: number; body: TriggerResponse }>;
  queryLocalTriggerResult?: (input: {
    sessionId: string;
    botId?: string;
    triggerId?: string;
  }) => Promise<{ status: number; bodyText: string }>;
  nonceCache?: PeerNonceCache;
  clock?: PeerClockLike;
  maxBodyBytes?: number;
  onWarn?: (message: string) => void;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded || res.headersSent || res.destroyed) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

function sendSignedRawJson(
  res: ServerResponse,
  status: number,
  bodyRaw: string,
  signCtx: {
    secret: string;
    path: string;
    sourceReplicaId: string;
    targetReplicaId: string;
    requestNonce: string;
  },
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded || res.headersSent || res.destroyed) return;
  const resSig = signPeerForwardResponse({
    secret: signCtx.secret,
    method: 'POST',
    path: signCtx.path,
    sourceReplicaId: signCtx.sourceReplicaId,
    targetReplicaId: signCtx.targetReplicaId,
    requestNonce: signCtx.requestNonce,
    status,
    bodyRaw,
  }).wire;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    [PEER_FORWARD_RESPONSE_SIG_HEADER]: resSig,
    ...extraHeaders,
  });
  res.end(bodyRaw);
}

/**
 * Create the internal `POST /__peer/trigger` and `POST /__peer/trigger-result`
 * handler. Mounted BEFORE browser cookie/CSRF gates; mutually authenticated via
 * shared-secret HMAC-SHA256 request & response signatures. Always executes
 * locally — never re-forwards.
 */
export function createPeerTriggerForwardHandler(deps: PeerTriggerForwardHandlerDeps): {
  handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean>;
} {
  const localReplicaId = normalizeReplicaId(deps.localReplicaId);
  const clock = deps.clock ?? realPeerClock;
  const nonceCache = deps.nonceCache ?? createPeerNonceCache({ clock });

  return {
    async handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
      const isTrigger = url.pathname === PEER_TRIGGER_PATH;
      const isTriggerResult = url.pathname === PEER_TRIGGER_RESULT_PATH;
      if (!isTrigger && !isTriggerResult) return false;

      if (req.method !== 'POST') {
        sendJson(res, 405, {
          ok: false,
          errorCode: 'bad_request',
          error: 'method not allowed',
        });
        return true;
      }

      if (url.search) {
        sendJson(res, 400, {
          ok: false,
          errorCode: 'bad_request',
          error: 'query parameters are not allowed on peer forward endpoint',
        });
        return true;
      }

      if (!deps.enabled || !deps.secret) {
        sendJson(res, 404, {
          ok: false,
          errorCode: 'bad_request',
          error: 'peer forwarding is disabled',
        });
        return true;
      }

      const expectedPath = isTrigger ? PEER_TRIGGER_PATH : PEER_TRIGGER_RESULT_PATH;
      const verified = await verifyPeerTriggerForwardRequest(req, {
        secret: deps.secret,
        localReplicaId,
        nonceCache,
        expectedPath,
        clock,
        ...(deps.maxBodyBytes !== undefined ? { maxBodyBytes: deps.maxBodyBytes } : {}),
      });
      if (!verified.ok) {
        deps.onWarn?.(`rejected peer forward (${verified.reason})`);
        sendJson(res, verified.httpStatus, {
          ok: false,
          errorCode: verified.reason === 'sig_mismatch' || verified.reason === 'replay' || verified.reason === 'ts_window' || verified.reason === 'ts_malformed'
            ? 'invalid_signature'
            : 'bad_request',
          error: `peer forward rejected: ${verified.reason}`,
        });
        return true;
      }

      const signCtx = {
        secret: deps.secret,
        path: expectedPath,
        sourceReplicaId: verified.sourceReplicaId,
        targetReplicaId: verified.targetReplicaId,
        requestNonce: verified.nonce,
      };
      const replySigned = (status: number, body: unknown, extraHeaders?: Record<string, string>) => {
        sendSignedRawJson(res, status, JSON.stringify(body), signCtx, extraHeaders);
      };

      let rawJson: unknown;
      try {
        rawJson = JSON.parse(verified.bodyRaw);
      } catch {
        replySigned(400, { ok: false, errorCode: 'bad_json', error: 'invalid JSON body' });
        return true;
      }

      if (isTriggerResult) {
        if (!isRecord(rawJson) || rawJson.version !== 1 || rawJson.type !== 'botmux.peer.trigger-result'
          || typeof rawJson.sessionId !== 'string' || !rawJson.sessionId.trim()) {
          replySigned(400, { ok: false, errorCode: 'bad_request', error: 'invalid trigger-result peer query payload' });
          return true;
        }
        if (!deps.queryLocalTriggerResult) {
          replySigned(404, { ok: false, error: 'unknown_session' });
          return true;
        }
        const sessionId = rawJson.sessionId.trim();
        const botId = typeof rawJson.botId === 'string' && rawJson.botId.trim() ? rawJson.botId.trim() : undefined;
        const triggerId = typeof rawJson.triggerId === 'string' && rawJson.triggerId.trim() ? rawJson.triggerId.trim() : undefined;
        const localRes = await deps.queryLocalTriggerResult({
          sessionId,
          ...(botId ? { botId } : {}),
          ...(triggerId ? { triggerId } : {}),
        });
        sendSignedRawJson(res, localRes.status, localRes.bodyText, signCtx, {
          [PEER_FORWARD_EXECUTED_REPLICA_HEADER]: localReplicaId,
          [PEER_FORWARD_FORWARDED_HEADER]: '1',
        });
        return true;
      }

      const payload = parsePeerTriggerForwardPayload(rawJson);
      if (!payload) {
        replySigned(400, { ok: false, errorCode: 'bad_request', error: 'invalid peer forward payload' });
        return true;
      }

      // Defense in depth: re-check actor/host privilege boundary & request shape
      // on the RAW signed request. A verified webhook peer payload carries the
      // caller identity in the signed `webhookUser` envelope; the edge's trigger
      // deliberately has no `runAs` yet — the receiving dispatchLocal
      // (dispatchTriggerRequest) injects it from webhookUser.email, matching the
      // Dashboard→daemon hop (trigger-api.ts). Normalize to that same shape
      // before the strict verified-webhook validation so the genuine payload is
      // not rejected for missing runAs; a raw request that already claims an
      // identity is still refused. A workingDir is exempt from the host-option
      // refusal only when the HMAC-signed marker proves that the webhook edge
      // already confined it to the connector root.
      const hasUnapprovedWorkingDir = hasTriggerHostOption(payload.request) && payload.webhookWorkingDir !== true;
      if (!payload.allowOwnerActor && (hasTriggerIdentityClaim(payload.request) || hasUnapprovedWorkingDir)) {
        replySigned(403, {
          ok: false,
          errorCode: 'actor_not_allowed',
          error: 'actor, runAs, and options.workingDir require the local Dashboard administrator token or trigger:host scope',
        });
        return true;
      }

      const validationRequest = payload.webhookUser
        ? { ...payload.request, runAs: payload.webhookUser.email, payloadTrusted: undefined }
        : payload.request;
      const valid = validateTriggerRequest(validationRequest, Boolean(payload.webhookUser), payload.allowOwnerActor);
      if (!valid.ok) {
        replySigned(valid.status, valid.body);
        return true;
      }

      // Check local shutdown/drain state before admitting work.
      if (deps.isShuttingDown()) {
        replySigned(503, {
          ok: false,
          errorCode: 'replica_draining',
          error: 'target replica is shutting down',
        });
        return true;
      }

      const targetSessionId = valid.request.target.sessionId?.trim();
      const targetsExistingLocalSession = Boolean(targetSessionId && deps.hasLocalLiveSession(targetSessionId));
      if (!targetsExistingLocalSession) {
        let draining = false;
        try {
          draining = await deps.isDraining();
        } catch (error) {
          deps.onWarn?.(`failed to check local drain state: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (draining) {
          replySigned(503, {
            ok: false,
            errorCode: 'replica_draining',
            error: 'target replica is draining',
          });
          return true;
        }
      }

      const result = await deps.dispatchLocal(
        valid.request,
        payload.logContext,
        payload.webhookUser,
        payload.connectorAgent,
        payload.webhookWorkingDir,
      );
      replySigned(result.status, result.body, {
        [PEER_FORWARD_EXECUTED_REPLICA_HEADER]: localReplicaId,
        [PEER_FORWARD_FORWARDED_HEADER]: '1',
      });
      return true;
    },
  };
}
