/**
 * Real Axios adapter for the hosted Lark OpenAPI proxy.
 *
 * Token exchange is terminated locally. Business requests retain the SDK's
 * method/path/query/body and are rewritten to the frozen v1 platform route with
 * a per-bot hbt and current generation/incarnation. After that narrow rewrite,
 * Axios's own Node HTTP adapter performs I/O so cancellation, timeouts,
 * multipart streaming, Range responses and AxiosError shapes stay aligned with
 * the direct SDK transport.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import axios from 'axios';
import type { AxiosAdapter, AxiosResponse, InternalAxiosRequestConfig } from 'axios';
import {
  normalizeHostedCredential,
  normalizeHostedGenerationState,
  type HostedCredential,
  type HostedCredentialProvider,
  type HostedGenerationProvider,
  type HostedGenerationState,
} from './hosted-credential.js';
import { canonicalHostedLarkOpenApiPathname } from './hosted-path.js';
import type { PlatformOriginFailover } from '../../../platform/origin-failover.js';

export const HOSTED_SYNTHETIC_OAUTH_BASE = 'https://hosted.local-only.invalid';
export const HOSTED_SYNTHETIC_ASSERTION = 'hosted-local-only-assertion';
export const HOSTED_PROXY_ERROR_HEADER = 'x-botmux-proxy-error';

const TENANT_JWT_BEARER_GRANT = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
const CLIENT_ASSERTION_TYPE_JWT_BEARER = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';

export interface TokenTermination {
  id: number;
  url: string;
  requestData: unknown;
  opaqueToken: string;
}

export interface AdapterRequestRecord {
  id: number;
  kind: 'token-terminated' | 'edge';
  method: string;
  originalUrl: string;
  originalOrigin: string;
  edgeUrl: string;
  /** Diagnostic copies always redact Authorization and Cookie. */
  outgoingHeaders: Record<string, string>;
  bodyKind: string;
}

export interface HostedAdapterDeps {
  platformUrl: string;
  appId: string;
  hostedBotId?: string;
  credentialProvider: HostedCredentialProvider;
  /** Omit to use generation/incarnation from the credential file snapshot. */
  generationProvider?: HostedGenerationProvider;
  onRecord?: (record: AdapterRequestRecord) => void;
  tokenTerminations?: TokenTermination[];
  /** Optional same-platform selector; absent means the legacy fixed-origin path. */
  originFailover?: PlatformOriginFailover;
  /** Refresh durable companions only after a transport failure (not on success hot paths). */
  originFailoverProvider?: () => PlatformOriginFailover | undefined;
  /** Test seam for transport outcomes; production retains Axios's Node adapter. */
  httpAdapter?: AxiosAdapter;
}

let adapterSequence = 0;

function normalizeHeaders(headers: unknown): Record<string, string> {
  const output: Record<string, string> = {};
  if (!headers || typeof headers !== 'object') return output;
  const input = headers as Record<string, unknown> & {
    forEach?: (callback: (value: unknown, key: string) => void) => void;
    toJSON?: () => Record<string, unknown>;
  };
  const append = (key: string, value: unknown) => {
    if (value !== undefined && value !== null) output[key.toLowerCase()] = String(value);
  };
  // Do not wrap cross-realm AxiosHeaders in this module's AxiosHeaders class.
  if (typeof input.forEach === 'function') {
    input.forEach((value, key) => append(String(key), value));
    return output;
  }
  const plain = typeof input.toJSON === 'function' ? input.toJSON() : input;
  for (const [key, value] of Object.entries(plain ?? {})) append(key, value);
  return output;
}

function isFormDataLike(data: unknown): data is {
  getHeaders(): Record<string, string>;
  pipe(destination: unknown): unknown;
} {
  return !!data && typeof data === 'object'
    && typeof (data as any).getHeaders === 'function'
    && typeof (data as any).pipe === 'function';
}

function isEmptyBody(data: unknown): boolean {
  if (data === undefined || data === null) return true;
  if (typeof data === 'string') return data.trim() === '' || data.trim() === '{}';
  if (Buffer.isBuffer(data) || data instanceof Uint8Array) {
    const text = Buffer.from(data).toString('utf8').trim();
    return text.length === 0 || text === '{}';
  }
  return false;
}

function bodyKind(data: unknown): string {
  if (data === undefined || data === null) return 'empty';
  if (isFormDataLike(data)) return 'form-data-stream';
  if (typeof FormData !== 'undefined' && data instanceof FormData) return 'native-formdata-stream';
  if (Buffer.isBuffer(data) || data instanceof Uint8Array) return 'bytes';
  if (typeof data === 'string') return 'string';
  if (data instanceof URLSearchParams) return 'urlencoded';
  if (typeof data === 'object' && typeof (data as any).pipe === 'function') return 'node-stream';
  return typeof data;
}

function diagnosticHeaders(headers: Record<string, string>): Record<string, string> {
  const output = { ...headers };
  if (output.authorization) output.authorization = 'Bearer [redacted]';
  if (output.cookie) output.cookie = '[redacted]';
  return output;
}

function localProtocolError(message: string): Error {
  const error = new Error(message) as Error & { code?: string };
  error.code = 'ERR_HOSTED_TRANSPORT';
  return error;
}

/** Use Axios's public getUri() so buildFullPath/buildURL and serializer options
 * remain byte-for-byte identical to the direct adapter. */
function originalRequestUrl(config: InternalAxiosRequestConfig): URL {
  const fullUrl = axios.getUri({
    url: config.url ?? '',
    baseURL: config.baseURL,
    params: config.params,
    paramsSerializer: config.paramsSerializer,
    allowAbsoluteUrls: config.allowAbsoluteUrls,
  });
  if (!/^https?:\/\//i.test(fullUrl)) {
    throw localProtocolError('Hosted adapter requires an absolute SDK request URL');
  }
  const parsed = new URL(fullUrl);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw localProtocolError('Hosted adapter accepts only HTTP(S) SDK request URLs');
  }
  return parsed;
}

function isSyntheticTokenRequest(parsed: URL, method: string): boolean {
  return parsed.origin === HOSTED_SYNTHETIC_OAUTH_BASE
    && parsed.pathname === '/oauth/v3/token'
    && method === 'POST';
}

function tokenRequestPayload(data: unknown): Record<string, unknown> | undefined {
  if (data instanceof URLSearchParams) return Object.fromEntries(data.entries());
  let value = data;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) value = Buffer.from(value).toString('utf8');
  if (typeof value === 'string') {
    const text = value;
    try {
      value = JSON.parse(text);
    } catch {
      // The pinned tenant assertion flow uses JSON; accepting form encoding here
      // keeps the guard equivalent if Axios is configured with that transform.
      try { return Object.fromEntries(new URLSearchParams(text).entries()); }
      catch { return undefined; }
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function isExactSyntheticTenantAssertion(
  parsed: URL,
  method: string,
  data: unknown,
  appId: string,
): boolean {
  if (!isSyntheticTokenRequest(parsed, method)) return false;
  const payload = tokenRequestPayload(data);
  if (!payload || Object.keys(payload).length !== 4) return false;
  return payload.grant_type === TENANT_JWT_BEARER_GRANT
    && payload.client_id === appId
    && payload.client_assertion_type === CLIENT_ASSERTION_TYPE_JWT_BEARER
    && payload.client_assertion === HOSTED_SYNTHETIC_ASSERTION;
}

function assertOpenApiPath(parsed: URL): void {
  // Canonicalization is only a security decision. The original parsed URL remains
  // untouched and is what the edge request below forwards.
  if (canonicalHostedLarkOpenApiPathname(parsed.pathname) === undefined) {
    throw localProtocolError('Hosted proxy rejects malformed, ambiguous, non-OpenAPI and credential exchange paths');
  }
}

export function getHostedProxyError(reason: unknown): string | undefined {
  const error = reason as {
    hostedProxyError?: unknown;
    response?: { headers?: Record<string, unknown> };
  } | null | undefined;
  const explicit = error?.hostedProxyError;
  if (typeof explicit === 'string' && explicit) return explicit;
  const header = error?.response?.headers?.[HOSTED_PROXY_ERROR_HEADER];
  return typeof header === 'string' && header ? header : undefined;
}

/**
 * Create the adapter passed to axios.create / the Lark SDK httpInstance.
 * No socket is opened until the token-origin and OpenAPI-path guards pass.
 */
export function createHostedAxiosAdapter(deps: HostedAdapterDeps): AxiosAdapter {
  const platformUrl = new URL(deps.platformUrl).origin;
  const defaultHttpAdapter = deps.httpAdapter ?? axios.getAdapter('http');
  let opaqueToken: string | undefined;
  let opaqueCredentialHash: string | undefined;
  let originFailover = deps.originFailover;

  const credentialSnapshot = async (): Promise<{
    credential: HostedCredential;
    generation: HostedGenerationState;
    hostedBotId: string;
  }> => {
    const credential = normalizeHostedCredential(await deps.credentialProvider());
    const hostedBotId = deps.hostedBotId ?? credential.hostedBotId;
    if (!hostedBotId) throw localProtocolError('Hosted bot id is not configured');
    if (deps.hostedBotId && credential.hostedBotId && deps.hostedBotId !== credential.hostedBotId) {
      throw localProtocolError('Hosted bot id does not match credentialRef');
    }
    const generation = deps.generationProvider
      ? normalizeHostedGenerationState(await deps.generationProvider())
      : normalizeHostedGenerationState(credential);
    return { credential, generation, hostedBotId };
  };

  return async function hostedAxiosAdapter(config: InternalAxiosRequestConfig): Promise<AxiosResponse> {
    const id = ++adapterSequence;
    const parsed = originalRequestUrl(config);
    const originalUrl = parsed.toString();
    const method = (config.method ?? 'get').toUpperCase();
    const headers = normalizeHeaders(config.headers);

    if (isSyntheticTokenRequest(parsed, method)) {
      if (!isExactSyntheticTenantAssertion(parsed, method, config.data, deps.appId)) {
        throw localProtocolError('Hosted synthetic token endpoint accepts only the exact tenant JWT-bearer assertion');
      }
      // Bind the SDK-visible opaque token to this adapter's current hbt without
      // exposing any hbt bytes. Rotation changes the opaque token as well.
      const { credential } = await credentialSnapshot();
      const credentialHash = createHash('sha256').update(credential.hbt).digest('hex');
      if (!opaqueToken || credentialHash !== opaqueCredentialHash) {
        opaqueToken = `hosted-opaque-${randomBytes(24).toString('base64url')}`;
        opaqueCredentialHash = credentialHash;
      }
      const termination: TokenTermination = {
        id,
        url: originalUrl,
        requestData: config.data,
        opaqueToken,
      };
      deps.tokenTerminations?.push(termination);
      deps.onRecord?.({
        id,
        kind: 'token-terminated',
        method,
        originalUrl,
        originalOrigin: parsed.origin,
        edgeUrl: '(terminated in adapter)',
        outgoingHeaders: diagnosticHeaders(headers),
        bodyKind: bodyKind(config.data),
      });
      return {
        data: { access_token: opaqueToken, token_type: 'Bearer', expires_in: 7200 },
        status: 200,
        statusText: 'OK',
        headers: {},
        config,
      };
    }

    assertOpenApiPath(parsed);
    await originFailover?.waitForSettled();
    const requestOrigin = originFailover?.activeOrigin() ?? platformUrl;

    const { credential, generation, hostedBotId } = await credentialSnapshot();
    for (const key of Object.keys(headers)) {
      if (key === 'authorization') delete headers[key];
    }
    headers.authorization = `Bearer ${credential.hbt}`;
    headers['x-botmux-hosted-bot-id'] = hostedBotId;
    headers['x-botmux-hosted-generation'] = String(generation.generation);
    headers['x-botmux-hosted-incarnation'] = String(generation.incarnation);
    headers['x-botmux-request-id'] = randomUUID();

    const getLike = method === 'GET' || method === 'HEAD';
    const originalBodyKind = bodyKind(config.data);
    const stripEmptyBody = getLike && isEmptyBody(config.data);
    if (stripEmptyBody) {
      config.data = undefined;
      delete headers['content-type'];
      delete headers['content-length'];
    }
    if (isFormDataLike(config.data)) {
      delete headers['content-type'];
      Object.assign(headers, config.data.getHeaders());
    }

    const edgePath = `/v1/machine/hosted-bots/${encodeURIComponent(deps.appId)}/lark-proxy${parsed.pathname}${parsed.search}`;
    const edgeUrl = new URL(edgePath, requestOrigin);
    deps.onRecord?.({
      id,
      kind: 'edge',
      method,
      originalUrl,
      originalOrigin: parsed.origin,
      edgeUrl: edgeUrl.toString(),
      outgoingHeaders: diagnosticHeaders(headers),
      bodyKind: stripEmptyBody ? `empty-get-body-stripped(${originalBodyKind})` : originalBodyKind,
    });

    // The default adapter must not append config.params a second time. Disable
    // redirects at the proxy boundary; the platform contract returns upstream
    // status/headers rather than turning a redirect into a credentialed second
    // origin request.
    config.url = edgeUrl.toString();
    config.baseURL = undefined;
    config.params = undefined;
    config.paramsSerializer = undefined;
    config.headers = headers as any;
    // Axios's Node adapter derives Basic Authorization from config.auth after
    // this adapter runs. Remove it so caller credentials cannot replace/leak
    // around the hosted Bearer token.
    delete config.auth;
    config.maxRedirects = 0;
    try {
      const response = await defaultHttpAdapter(config);
      originFailover?.noteSuccess(requestOrigin);
      return response;
    } catch (reason) {
      const proxyError = getHostedProxyError(reason);
      if (proxyError && reason && typeof reason === 'object') {
        (reason as any).hostedProxyError = proxyError;
      }
      if ((reason as { response?: unknown } | null)?.response !== undefined) {
        // Every HTTP result (including 401/403/4xx/5xx) proves transport health.
        originFailover?.noteSuccess(requestOrigin);
      } else {
        // Do not replay the request: streamed/non-idempotent bodies may already
        // have been consumed. The next SDK call uses a verified new origin.
        // A registered ACK may have learned the pair after this client was built;
        // refresh only on this cold/error path, never on successful API calls.
        if (deps.originFailoverProvider) originFailover = deps.originFailoverProvider();
        await originFailover?.noteTransportError(reason, requestOrigin);
      }
      throw reason;
    }
  };
}

/** Match the SDK default response-unwrapper, including stream $return_headers. */
export function createHostedHttpInstance(
  adapter: AxiosAdapter,
  options: { timeoutMs?: number } = {},
): any {
  const instance = axios.create({ adapter, timeout: options.timeoutMs ?? 30_000 });
  instance.interceptors.response.use((response: AxiosResponse) => {
    if ((response.config as any)?.['$return_headers']) {
      return { data: response.data, headers: response.headers,
        ...((response.config as any)?.['$return_status'] ? { status: response.status } : {}) };
    }
    return response.data;
  });
  return instance;
}
