import { Buffer } from 'node:buffer';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Agent } from 'node:http';
import type { Socket } from 'node:net';
import {
  EXPECTED_CORE_BOOT_HEADER,
  NATIVE_GATEWAY_CORE_PROOF_HEADER,
  signNativeGatewayCoreProof,
  NATIVE_GATEWAY_CAPABILITIES,
  NATIVE_GATEWAY_PROTOCOL_VERSION,
  NATIVE_GATEWAY_TRIGGER_PATH,
  nativeGatewayInterruptPath,
  nativeGatewaySourceIdentityPath,
  nativeGatewayTriggerResultPath,
  type NativeGatewayCapability,
  type NativeGatewaySourceIdentity,
} from '../../../src/core/native-gateway-contract.js';
import type { TriggerRequest, TriggerResponse } from '../../../src/services/trigger-types.js';
import { directLoopbackRequest, DirectLoopbackSocketIdentityError } from './internal/loopback.js';

const CREDENTIAL_RE = /^[A-Za-z0-9_-]{43,256}$/;
const CAPABILITIES = new Set<string>(NATIVE_GATEWAY_CAPABILITIES);
const CLIENT_REQUIRED_CAPABILITIES: readonly NativeGatewayCapability[] = [
  'trigger', 'trigger-result', 'interrupt', 'source-identity',
];
const MAX_RESPONSE_BYTES = 1024 * 1024;

export class NativeGatewayCoreRejectedError extends Error {
  override readonly name = 'NativeGatewayCoreRejectedError';
  readonly code = 'native_gateway_core_request_rejected';
  constructor(readonly status: number) {
    super('native_gateway_core_request_rejected');
  }
}

/** A missing/malformed response, timeout, network failure, 408/429 or 5xx. */
export class NativeGatewayCoreUnavailableError extends Error {
  override readonly name = 'NativeGatewayCoreUnavailableError';
  readonly code = 'native_gateway_core_unavailable';
  constructor() {
    super('native_gateway_core_unavailable');
  }
}

export class NativeGatewayCoreIdentityError extends Error {
  override readonly name = 'NativeGatewayCoreIdentityError';
  constructor(readonly code: 'native_gateway_core_identity_mismatch' | 'native_gateway_core_proof_required' | 'native_gateway_core_proof_invalid') {
    super(code);
  }
}

export interface NativeGatewayCoreClientOptions {
  /** Exactly `http://127.0.0.1:<port>` (an optional trailing slash is accepted). */
  url: string;
  /** Dedicated credential generated for this one core; never a Dashboard secret. */
  credential: string;
  /** Spawned child PID. A source response naming any other PID is rejected. */
  expectedPid: number;
  expectedBotId: string;
  signal?: AbortSignal;
  /** Total per-request ceiling, including its response body. */
  timeoutMs?: number;
}

function validPid(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function validateCapabilities(value: unknown): value is NativeGatewayCapability[] {
  if (!Array.isArray(value)) return false;
  const seen = new Set(value);
  if (seen.size !== value.length) return false;
  return value.every(capability => typeof capability === 'string' && CAPABILITIES.has(capability))
    && CLIENT_REQUIRED_CAPABILITIES.every(capability => seen.has(capability));
}

function validTerminal(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const terminal = value as Record<string, unknown>;
  return nonEmptyString(terminal.sessionId)
    && validPid(terminal.workerPid)
    && (terminal.workerProcessStart === undefined || nonEmptyString(terminal.workerProcessStart))
    && Number.isSafeInteger(terminal.proxyPort)
    && (terminal.proxyPort as number) >= 1
    && (terminal.proxyPort as number) <= 65_535;
}

/** Parse an untrusted sourceIdentity body against this launch's birth identity. */
export function parseNativeGatewaySourceIdentity(
  value: unknown,
  expected: { expectedPid: number; expectedBotId: string; expectedBootId?: string },
): NativeGatewaySourceIdentity {
  const identity = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
  if (!identity || identity.ok !== true || identity.coreOnly !== true
    || !validPid(identity.pid) || identity.pid !== expected.expectedPid
    || !nonEmptyString(identity.coreBotId) || identity.coreBotId !== expected.expectedBotId
    || !nonEmptyString(expected.expectedBotId)
    || !nonEmptyString(identity.bootInstanceId) || identity.bootInstanceId.length > 256
    || (expected.expectedBootId !== undefined && identity.bootInstanceId !== expected.expectedBootId)
    || !nonEmptyString(identity.processStart)
    || identity.protocolVersion !== NATIVE_GATEWAY_PROTOCOL_VERSION
    || !validateCapabilities(identity.capabilities)
    || !validTerminal(identity.terminal)) {
    throw new NativeGatewayCoreIdentityError('native_gateway_core_identity_mismatch');
  }
  return identity as unknown as NativeGatewaySourceIdentity;
}

function authHeaders(credential: string, method: 'GET' | 'POST', path: string, port: number): Record<string, string> {
  // Same canonical binding and HMAC input as dashboard/auth.ts signCliAuth and
  // cliAuthBind. The verifier deliberately excludes the query string.
  const pathname = new URL(path, `http://127.0.0.1:${port}`).pathname;
  const bind = `${method} ${pathname} ${port}`;
  const ts = Math.floor(Date.now() / 1000).toString();
  const nonce = randomBytes(8).toString('hex');
  const sig = createHmac('sha256', credential)
    .update(`${ts}:${nonce}:${bind}`)
    .digest('base64url');
  return {
    'X-Botmux-Cli-Ts': ts,
    'X-Botmux-Cli-Nonce': nonce,
    'X-Botmux-Cli-Auth': sig,
  };
}

function proofMatches(provided: string, expected: string): boolean {
  const actual = Buffer.from(provided, 'base64url');
  const wanted = Buffer.from(expected, 'base64url');
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}

const ASYNC_TRIGGER_STATES = new Set(['running', 'completed', 'failed', 'interrupted', 'not_found']);

interface VerifiedCoreJson {
  body: Record<string, unknown>;
  socket: Socket;
}

/**
 * Narrow client for the dedicated core launched by one native gateway.
 * prove() authenticates BOTH the core identity and its actual keep-alive socket.
 * Business operations may reuse only that socket. A close/rebind invalidates the
 * cached boot before another business body can be written; the caller must prove
 * the replacement explicitly. No request is replayed automatically.
 */
export class NativeGatewayCoreClient {
  readonly #port: number;
  readonly #credential: string;
  readonly #expectedPid: number;
  readonly #expectedBotId: string;
  readonly #signal: AbortSignal | undefined;
  readonly #timeoutMs: number;
  #bootId: string | undefined;
  #socket: Socket | undefined;
  #agent: Agent = NativeGatewayCoreClient.newAgent();

  private static newAgent(): Agent {
    // One client has exactly one authenticated connection. Concurrent callers
    // queue on it rather than silently opening an unauthenticated sibling.
    return new Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });
  }

  constructor(options: NativeGatewayCoreClientOptions) {
    let url: URL;
    try { url = new URL(options.url); } catch { throw new TypeError('invalid_native_gateway_core_binding'); }
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port
      || url.username || url.password || url.pathname !== '/' || url.search || url.hash
      || !Number.isSafeInteger(Number(url.port)) || Number(url.port) < 1 || Number(url.port) > 65_535
      || !CREDENTIAL_RE.test(options.credential)
      || !validPid(options.expectedPid) || !nonEmptyString(options.expectedBotId)
      || (options.timeoutMs !== undefined
        && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1))) {
      throw new TypeError('invalid_native_gateway_core_binding');
    }
    this.#port = Number(url.port);
    this.#credential = options.credential;
    this.#expectedPid = options.expectedPid;
    this.#expectedBotId = options.expectedBotId;
    this.#signal = options.signal;
    this.#timeoutMs = options.timeoutMs ?? 15_000;
  }

  #invalidate(): void {
    this.#bootId = undefined;
    this.#socket = undefined;
    this.#agent.destroy();
    this.#agent = NativeGatewayCoreClient.newAgent();
  }

  #trackProof(socket: Socket, bootId: string): void {
    if (socket.destroyed) throw new NativeGatewayCoreUnavailableError();
    this.#socket = socket;
    this.#bootId = bootId;
    socket.once('close', () => {
      if (this.#socket !== socket) return;
      this.#socket = undefined;
      this.#bootId = undefined;
    });
  }

  async #json(path: string, body?: unknown, prove = false): Promise<VerifiedCoreJson> {
    const method = body === undefined ? 'GET' : 'POST';
    if (!prove && (!this.#bootId || !this.#socket)) {
      this.#invalidate();
      throw new NativeGatewayCoreIdentityError('native_gateway_core_proof_required');
    }
    const authentication = authHeaders(this.#credential, method, path, this.#port);
    const headers = {
      'content-type': 'application/json',
      ...(!prove ? { [EXPECTED_CORE_BOOT_HEADER]: this.#bootId! } : {}),
      ...authentication,
    };
    let response;
    try {
      response = await directLoopbackRequest({
        port: this.#port,
        path,
        method,
        headers,
        agent: this.#agent,
        ...(!prove ? { expectedSocket: this.#socket! } : {}),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...(this.#signal ? { signal: this.#signal } : {}),
        timeoutMs: this.#timeoutMs,
        maxResponseBytes: MAX_RESPONSE_BYTES,
      });
    } catch (error) {
      this.#invalidate();
      if (error instanceof DirectLoopbackSocketIdentityError) {
        throw new NativeGatewayCoreIdentityError('native_gateway_core_proof_required');
      }
      throw new NativeGatewayCoreUnavailableError();
    }

    // Every response, not just the initial identity, must prove possession of the
    // dedicated credential and bind the exact bytes to this request challenge.
    const provided = response.headers[NATIVE_GATEWAY_CORE_PROOF_HEADER];
    const expected = signNativeGatewayCoreProof(this.#credential, {
      ts: authentication['X-Botmux-Cli-Ts'],
      nonce: authentication['X-Botmux-Cli-Nonce'],
      method,
      path: new URL(path, `http://127.0.0.1:${this.#port}`).pathname,
      port: this.#port,
      body: response.body,
    });
    if (typeof provided !== 'string' || !proofMatches(provided, expected)) {
      this.#invalidate();
      throw new NativeGatewayCoreIdentityError('native_gateway_core_proof_invalid');
    }
    if (response.status === 409) this.#invalidate();
    if (response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status)) {
      throw new NativeGatewayCoreRejectedError(response.status);
    }
    if (response.status < 200 || response.status >= 300) {
      throw new NativeGatewayCoreUnavailableError();
    }
    try {
      const parsed: unknown = JSON.parse(response.body.toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not_an_object');
      return { body: parsed as Record<string, unknown>, socket: response.socket };
    } catch {
      this.#invalidate();
      throw new NativeGatewayCoreUnavailableError();
    }
  }

  /** Prove PID/bot/boot/protocol and bind that boot to the authenticated socket. */
  async prove(): Promise<NativeGatewaySourceIdentity> {
    // Re-proof always starts with a fresh connection; an old peer cannot lend its
    // previous socket authority to the replacement being authenticated.
    this.#invalidate();
    try {
      const response = await this.#json(nativeGatewaySourceIdentityPath(), undefined, true);
      const identity = parseNativeGatewaySourceIdentity(response.body, {
        expectedPid: this.#expectedPid,
        expectedBotId: this.#expectedBotId,
      });
      this.#trackProof(response.socket, identity.bootInstanceId);
      return identity;
    } catch (error) {
      this.#invalidate();
      throw error;
    }
  }

  /** Re-read identity on the same authenticated socket, pinned to its boot. */
  async sourceIdentity(sessionId?: string): Promise<NativeGatewaySourceIdentity> {
    const expectedBootId = this.#bootId;
    if (!expectedBootId) throw new NativeGatewayCoreIdentityError('native_gateway_core_proof_required');
    try {
      const response = await this.#json(nativeGatewaySourceIdentityPath(sessionId));
      return parseNativeGatewaySourceIdentity(response.body, {
        expectedPid: this.#expectedPid,
        expectedBotId: this.#expectedBotId,
        expectedBootId,
      });
    } catch (error) {
      if (error instanceof NativeGatewayCoreIdentityError) this.#invalidate();
      throw error;
    }
  }

  #triggerResponse(body: Record<string, unknown>, result: boolean): TriggerResponse {
    if (typeof body.ok !== 'boolean'
      || (body.state !== undefined && !ASYNC_TRIGGER_STATES.has(String(body.state)))
      || (result && body.state === undefined)) {
      this.#invalidate();
      throw new NativeGatewayCoreUnavailableError();
    }
    return body as unknown as TriggerResponse;
  }

  async trigger(request: TriggerRequest): Promise<TriggerResponse> {
    return this.#triggerResponse((await this.#json(NATIVE_GATEWAY_TRIGGER_PATH, request)).body, false);
  }

  async result(sessionId: string, triggerId: string): Promise<TriggerResponse> {
    return this.#triggerResponse(
      (await this.#json(nativeGatewayTriggerResultPath(sessionId, triggerId))).body,
      true,
    );
  }

  async interrupt(sessionId: string, triggerId: string): Promise<void> {
    const response = await this.#json(nativeGatewayInterruptPath(sessionId, triggerId), {});
    if (response.body.ok !== true) {
      this.#invalidate();
      throw new NativeGatewayCoreUnavailableError();
    }
  }
}
