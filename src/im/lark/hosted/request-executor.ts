/**
 * Unified JSON/SDK execution surface for Bot-owned Lark OpenAPI calls.
 *
 * Direct mode retains the existing credential sources: appSecret token exchange
 * or the configured clientAssertion provider. Hosted mode always constructs the
 * M1 hosted client; its SDK-visible token is opaque and terminated locally by
 * HostedAxiosAdapter. No QPS limiter or retry loop lives here — api-gate and the
 * calling business operation keep that ownership.
 */
import type { Client as LarkClient } from '@larksuiteoapi/node-sdk';
import { createDetachedLarkClient, getBot, type BotConfig } from '../../../bot-registry.js';
import { raceDeadline, type LarkClientAssertionConfig } from '../client-assertion.js';
import { getHostedProxyError } from './hosted-axios-adapter.js';
import type { HostedLarkTransport } from './hosted-client-factory.js';
import { larkHosts, normalizeBrand, type Brand } from '../lark-runtime-hosts.js';

export interface LarkRequestIdentity {
  appId: string;
  appSecret?: string;
  brand?: Brand;
  openApiBaseUrl?: string;
  clientAssertion?: LarkClientAssertionConfig;
  larkTransport?: BotConfig['larkTransport'];
  /** Non-persisted enrollment/runtime providers, primarily for setup and tests. */
  hostedTransport?: HostedLarkTransport;
}

export type LarkRequestTransportOptions = Pick<LarkRequestIdentity, 'larkTransport' | 'hostedTransport'>;

export function larkRequestIdentityFromBot(
  bot: Pick<BotConfig, 'larkAppId' | 'larkAppSecret' | 'brand' | 'openApiBaseUrl' | 'clientAssertion' | 'larkTransport'>,
  hostedTransport?: HostedLarkTransport,
): LarkRequestIdentity {
  return {
    appId: bot.larkAppId,
    appSecret: bot.larkAppSecret,
    brand: normalizeBrand(bot.brand),
    openApiBaseUrl: bot.openApiBaseUrl,
    clientAssertion: bot.clientAssertion,
    larkTransport: bot.larkTransport,
    ...(hostedTransport ? { hostedTransport } : {}),
  };
}

export interface LarkJsonRequest {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** A single /open-apis/ path, never an arbitrary upstream origin. */
  path: string;
  params?: Record<string, unknown>;
  data?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Direct-fetch compatibility. Hosted adapters always disable redirects. */
  redirect?: RequestRedirect;
}

export interface DirectTenantCredential {
  body: any;
  token?: string;
  tokenExpiresIn: number;
}

export type LarkRequestPreparation =
  | { ok: true }
  | { ok: false; code?: unknown; msg?: unknown };

export type LarkRequestErrorCategory = 'hosted-proxy' | 'http' | 'transport' | 'local';

export interface LarkRequestErrorClassification {
  category: LarkRequestErrorCategory;
  status?: number;
  proxyError?: string;
}

/** Preserve platform/upstream failure boundaries without serializing Axios config. */
export function classifyLarkRequestError(error: unknown): LarkRequestErrorClassification {
  const value = error as {
    code?: unknown;
    response?: { status?: unknown };
  } | null | undefined;
  const proxyError = getHostedProxyError(error);
  const rawStatus = value?.response?.status;
  const status = typeof rawStatus === 'number' ? rawStatus : undefined;
  if (proxyError) return { category: 'hosted-proxy', ...(status !== undefined ? { status } : {}), proxyError };
  if (status !== undefined) return { category: 'http', status };
  if (value?.code === 'ERR_HOSTED_TRANSPORT') return { category: 'local' };
  return { category: 'transport' };
}

/**
 * Map a failed `prepare()` result to the historical dashboard scope-check
 * wording. A `code: 0` envelope with no usable token is a malformed/empty
 * success (not a wrong secret) for BOTH app-secret and clientAssertion sources.
 */
export function credentialPreparationError(prepared: LarkRequestPreparation): string | undefined {
  if (prepared.ok) return undefined;
  if (prepared.code === 0) return 'tenant_access_token unavailable';
  return `invalid_credentials: code=${prepared.code ?? '?'} msg=${prepared.msg ?? ''}`;
}

function effectiveSignal(options: { signal?: AbortSignal; timeoutMs?: number }): AbortSignal | undefined {
  const timeout = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? AbortSignal.timeout(Math.max(1, Math.floor(options.timeoutMs)))
    : undefined;
  if (options.signal && timeout) return AbortSignal.any([options.signal, timeout]);
  return options.signal ?? timeout;
}

function directTokenUnavailable(body: any): Error {
  const error = new Error(`tenant_access_token unavailable (code=${String(body?.code ?? '?')})`) as Error & { code?: string };
  error.code = 'LARK_TENANT_CREDENTIAL_UNAVAILABLE';
  return error;
}

const OPENAPI_PATH_PREFIX = '/open-apis/';

/**
 * Validate the declared /open-apis/ boundary the same way the hosted adapter
 * does: reject backslashes/encoded separators and verify the URL-normalized
 * pathname still lies under /open-apis/. The raw prefix alone is bypassable by
 * dot-segments such as `/open-apis/../oauth/v3/token`, which `new URL` resolves
 * outside the namespace while the Bearer token is still attached.
 */
function assertSafeOpenApiPath(path: string): void {
  if (!path.startsWith(OPENAPI_PATH_PREFIX)) {
    throw new Error('Lark request executor accepts only /open-apis/ paths');
  }
  if (path.includes('\\') || /%2f|%5c/i.test(path)) {
    throw new Error('Lark request executor rejects ambiguous path separators');
  }
  let normalizedPathname: string;
  try {
    normalizedPathname = new URL(path, 'https://open.feishu.cn').pathname;
  } catch {
    throw new Error('Lark request executor received a malformed path');
  }
  if (!normalizedPathname.startsWith(OPENAPI_PATH_PREFIX)) {
    throw new Error('Lark request executor accepts only /open-apis/ paths');
  }
}

async function readDirectJson(response: Response): Promise<any> {
  try {
    return await response.json();
  } catch (error) {
    if (error && typeof error === 'object') (error as any).httpStatus = response.status;
    throw error;
  }
}

function selectedTransport(identity: LarkRequestIdentity): BotConfig['larkTransport'] {
  if (identity.larkTransport !== undefined) return identity.larkTransport;
  // Only the legacy app-version path opts into this lookup. Setup/direct
  // rollback and registration must keep their caller-selected transport: an
  // implicit hosted switch would make their direct branch disagree with the
  // executor and could bypass the intended credential-validation sequence.
  try {
    const registered = getBot(identity.appId).config;
    if (registered.larkAppId === identity.appId) return registered.larkTransport;
  } catch { /* setup-time identities are not registered yet */ }
  return undefined;
}

export function createLarkRequestExecutor(
  identity: LarkRequestIdentity,
  options: { inheritRegisteredTransport?: boolean } = {},
) {
  const transport = options.inheritRegisteredTransport === true
    ? selectedTransport(identity)
    : identity.larkTransport;
  const hosted = transport?.mode === 'hosted';
  let client: LarkClient | undefined;
  let credentialFlight: Promise<DirectTenantCredential> | undefined;

  const withClient = async <T>(operation: (client: LarkClient) => Promise<T>): Promise<T> => {
    client ??= createDetachedLarkClient({
      larkAppId: identity.appId,
      larkAppSecret: identity.appSecret ?? '',
      brand: normalizeBrand(identity.brand),
      openApiBaseUrl: identity.openApiBaseUrl,
      clientAssertion: identity.clientAssertion,
      larkTransport: transport,
    }, identity.hostedTransport);
    return operation(client);
  };

  const readDirectCredential = (
    options: { signal?: AbortSignal; timeoutMs?: number; redirect?: RequestRedirect } = {},
  ): Promise<DirectTenantCredential> => {
    if (hosted) {
      return Promise.reject(new Error('Hosted identity has no direct tenant credential'));
    }
    credentialFlight ??= (async (): Promise<DirectTenantCredential> => {
      if (identity.clientAssertion) {
        const token = await raceDeadline(
          withClient(async current => await (current as any).tokenManager.getTenantAccessToken() as string),
          options.timeoutMs ?? 10_000,
          'client assertion token',
        );
        return { body: { code: 0 }, token, tokenExpiresIn: 7200 };
      }
      const openApi = larkHosts(normalizeBrand(identity.brand), identity.openApiBaseUrl).openApi;
      const response = await fetch(`${openApi}/open-apis/auth/v3/tenant_access_token/internal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ app_id: identity.appId, app_secret: identity.appSecret ?? '' }),
        signal: effectiveSignal(options),
        ...(options.redirect ? { redirect: options.redirect } : {}),
      });
      const body = await readDirectJson(response);
      return {
        body,
        token: body?.code === 0 && typeof body?.tenant_access_token === 'string'
          ? body.tenant_access_token
          : undefined,
        tokenExpiresIn: body?.expire ?? 7200,
      };
    })();
    return credentialFlight;
  };

  const prepare = async (
    options: { signal?: AbortSignal; timeoutMs?: number; redirect?: RequestRedirect } = {},
  ): Promise<LarkRequestPreparation> => {
    // Hosted never exchanges or exposes a tenant token. Actual hbt and runtime
    // fences are read lazily by the adapter when the business request executes.
    if (hosted) return { ok: true };
    const credential = await readDirectCredential(options);
    return credential.token
      ? { ok: true }
      : { ok: false, code: credential.body?.code, msg: credential.body?.msg };
  };

  const requestJson = async <T>(request: LarkJsonRequest): Promise<T> => {
    assertSafeOpenApiPath(request.path);
    const method = request.method ?? 'GET';
    if (hosted) {
      return withClient(async current => await (current as any).request({
        method,
        url: request.path,
        ...(request.params ? { params: request.params } : {}),
        ...(request.data !== undefined && method !== 'GET' ? { data: request.data } : {}),
        ...(request.headers ? { headers: request.headers } : {}),
        ...(request.timeoutMs !== undefined ? { timeout: request.timeoutMs } : {}),
        ...(request.signal ? { signal: request.signal } : {}),
      }) as T);
    }

    const credential = await readDirectCredential(request);
    if (!credential.token) throw directTokenUnavailable(credential.body);
    const openApi = larkHosts(normalizeBrand(identity.brand), identity.openApiBaseUrl).openApi;
    const url = new URL(request.path, openApi);
    if (url.origin !== new URL(openApi).origin || !url.pathname.startsWith(OPENAPI_PATH_PREFIX)) {
      throw new Error('Lark request executor accepts only /open-apis/ paths');
    }
    for (const [key, value] of Object.entries(request.params ?? {})) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const item of value) url.searchParams.append(key, String(item));
      } else {
        url.searchParams.set(key, String(value));
      }
    }
    const response = await fetch(url.toString(), {
      method,
      headers: {
        ...(request.data !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...request.headers,
        Authorization: `Bearer ${credential.token}`,
      },
      ...(request.data !== undefined && method !== 'GET'
        ? { body: typeof request.data === 'string' ? request.data : JSON.stringify(request.data) }
        : {}),
      signal: effectiveSignal(request),
      ...(request.redirect ? { redirect: request.redirect } : {}),
    });
    return await readDirectJson(response) as T;
  };

  return { prepare, readDirectCredential, requestJson, withClient };
}
