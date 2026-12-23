/**
 * Unified Lark OAuth & tenant-token helpers supporting both `appSecret` and
 * opt-in RFC 7523 `private_key_jwt` (`clientAssertion`) authentication.
 *
 * Secret mode preserves legacy `/open-apis/auth/v3/tenant_access_token/internal`
 * and `/open-apis/authen/v2/oauth/token` behavior unchanged. Client assertion
 * mode exchanges short-lived assertions at `${oauthBaseUrl}/oauth/v3/token`
 * (or via `targetInfo` proxy routing with `X-Target-Service`), caches tenant
 * tokens with proactive pre-expiry renewal, and invalidates + retries once on
 * auth rejection.
 */
import type * as Lark from '@larksuiteoapi/node-sdk';
import {
  computeProactiveRefreshAtMs,
  createLarkClientAssertionProvider,
  type CachingClientAssertionProvider,
  type LarkClientAssertionConfig,
} from './client-assertion.js';
import { larkHosts, normalizeBrand, type Brand } from './lark-runtime-hosts.js';
import { normalizeOpenApiBaseUrl } from './open-api-base-url.js';

export const OAUTH_TOKEN_URI = '/oauth/v3/token';
export const GRANT_TYPE_JWT_BEARER = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
export const CLIENT_ASSERTION_TYPE_JWT_BEARER = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
export const X_TARGET_SERVICE = 'X-Target-Service';

const OFFICIAL_OAUTH_BASE_URLS: Readonly<Record<string, string>> = Object.freeze({
  'open.feishu.cn': 'https://accounts.feishu.cn',
  'open.larksuite.com': 'https://accounts.larksuite.com',
});

// ─── Runtime Client Assertion Registry (cycle-free, mirrors hosted-oauth-transport) ───

const registeredClientAssertions = new Map<string, LarkClientAssertionConfig>();

export function syncClientAssertionApp(appId: string, config: LarkClientAssertionConfig | undefined): void {
  if (!appId) return;
  if (!config) {
    registeredClientAssertions.delete(appId);
    return;
  }
  registeredClientAssertions.set(appId, config);
}

export function registeredClientAssertionFor(appId: string): LarkClientAssertionConfig | undefined {
  return registeredClientAssertions.get(appId);
}

export function clearClientAssertionRegistry(appId?: string): void {
  if (appId === undefined) {
    registeredClientAssertions.clear();
    return;
  }
  registeredClientAssertions.delete(appId);
}

// ─── OAuth URL, Audience & Proxy Routing Helpers ─────────────────────────────

function ensureScheme(raw: string): string {
  return raw.includes('://') ? raw : `https://${raw}`;
}

/** Extract the audience host (including port when explicit) from a URL or host. */
export function extractAudFromUrl(rawUrl: string): string {
  const parsed = new URL(ensureScheme(rawUrl.trim()));
  if (!parsed.host) throw new Error(`invalid url: ${rawUrl}`);
  return parsed.host;
}

/**
 * Resolve the OAuth base origin for client assertion token exchange:
 * 1. Explicit `oauthBaseUrl` (strictly normalized origin)
 * 2. Official OpenAPI origin mapping (`open.feishu.cn` -> `https://accounts.feishu.cn`,
 *    `open.larksuite.com` -> `https://accounts.larksuite.com`)
 * 3. Otherwise throw: custom OpenAPI origins must configure `oauthBaseUrl` explicitly.
 */
export function resolveClientAssertionOauthBaseUrl(input: {
  oauthBaseUrl?: string;
  brand?: Brand;
  openApiBaseUrl?: string;
}): string {
  if (input.oauthBaseUrl) {
    return normalizeOpenApiBaseUrl(input.oauthBaseUrl.trim());
  }
  const effectiveOpenApi = larkHosts(normalizeBrand(input.brand), input.openApiBaseUrl).openApi;
  const aud = extractAudFromUrl(effectiveOpenApi);
  const mapped = OFFICIAL_OAUTH_BASE_URLS[aud];
  if (mapped) return mapped;
  throw new Error(
    'clientAssertion.oauthBaseUrl is required when using a non-official OpenAPI base URL',
  );
}

/**
 * Build a validated proxy URL when a provider returns `targetInfo`.
 * Mirrors `@larksuiteoapi/node-sdk` security rules: HTTPS only, no userinfo,
 * no path traversal segments.
 */
export function buildAssertionProxyUrl(targetInfo: Lark.TargetInfo, apiPath: string): string {
  if (!apiPath.startsWith('/')) {
    throw new Error('apiPath must start with /');
  }
  const parsed = new URL(ensureScheme(targetInfo.targetService.trim()));
  if (parsed.protocol !== 'https:') {
    throw new Error('targetService must use https');
  }
  if (parsed.username || parsed.password) {
    throw new Error('targetService must not contain userinfo');
  }
  const prefix = targetInfo.targetPrefix ?? '';
  if (prefix !== '' && !prefix.startsWith('/')) {
    throw new Error('targetPrefix must start with /');
  }
  const path = `${prefix}${apiPath}`.replace(/\/{2,}/g, '/');
  if (/(^|\/)\.\.(\/|$)/.test(path)) {
    throw new Error('targetPrefix must not contain path traversal');
  }
  const resolved = new URL(path, parsed.origin);
  if (resolved.origin !== parsed.origin) {
    throw new Error('targetPrefix must not change proxy origin');
  }
  return resolved.toString();
}

function effectiveSignal(options: { signal?: AbortSignal; timeoutMs?: number }): AbortSignal | undefined {
  const timeout = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? AbortSignal.timeout(Math.max(1, Math.floor(options.timeoutMs)))
    : undefined;
  if (options.signal && timeout) return AbortSignal.any([options.signal, timeout]);
  return options.signal ?? timeout;
}

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const err = new Error(typeof signal.reason === 'string' && signal.reason ? signal.reason : 'The operation was aborted');
  err.name = 'AbortError';
  return err;
}

function raceAbortSignal<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) {
    void work.catch(() => {});
    return Promise.reject(abortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

async function readJsonResponse(response: Response): Promise<any> {
  try {
    return await response.json();
  } catch (error) {
    if (error && typeof error === 'object') (error as any).httpStatus = response.status;
    throw error;
  }
}

const NON_ASSERTION_OAUTH_ERRORS = new Set([
  'authorization_pending',
  'slow_down',
  'access_denied',
  'expired_token',
]);

function isTatAssertionRejection(status: number, body: any): boolean {
  const err = typeof body?.error === 'string' ? body.error.toLowerCase() : '';
  if (err && NON_ASSERTION_OAUTH_ERRORS.has(err)) return false;
  if (status === 401 || status === 403) return true;
  if (err === 'invalid_client' || err === 'unauthorized_client' || err === 'invalid_grant' || err === 'invalid_request') {
    return true;
  }
  if (status === 400 && !err) return true;
  return false;
}

function isUatAssertionRejection(status: number, body: any): boolean {
  const err = typeof body?.error === 'string' ? body.error.toLowerCase() : '';
  if (err && NON_ASSERTION_OAUTH_ERRORS.has(err)) return false;
  if (status === 401 || status === 403) return true;
  return err === 'invalid_client' || err === 'unauthorized_client';
}

// ─── Tenant Access Token Cache + Unified Fetch ───────────────────────────────

interface CachedTatEntry {
  token: string;
  expiresIn: number;
  expiresAtMs: number;
  refreshAtMs: number;
  body: any;
}

const tatCache = new Map<string, CachedTatEntry>();
const tatCacheKeysByAppId = new Map<string, Set<string>>();
const tatInFlight = new Map<string, Promise<TenantAccessTokenResult>>();
const tatKeyGenerations = new Map<string, number>();
const tatAppGenerations = new Map<string, number>();
let tatGlobalGeneration = 0;

/**
 * Upper bound for one shared tenant-token flight. The assertion provider has
 * its own subprocess timeout (10–15s); this covers the OAuth POST and guarantees
 * the single-flight entry is always released even if the transport never settles.
 */
const TAT_SHARED_FLIGHT_TIMEOUT_MS = 30_000;

function tatCacheKey(appId: string, oauthBaseUrl: string, config: LarkClientAssertionConfig | undefined): string {
  return `${appId}::${oauthBaseUrl}::${JSON.stringify(config ?? null)}`;
}

function trackTatKey(appId: string, key: string): void {
  let keys = tatCacheKeysByAppId.get(appId);
  if (!keys) {
    keys = new Set();
    tatCacheKeysByAppId.set(appId, keys);
  }
  keys.add(key);
}

function bumpTatKeyGeneration(key: string): void {
  tatCache.delete(key);
  tatInFlight.delete(key);
  tatKeyGenerations.set(key, (tatKeyGenerations.get(key) ?? 0) + 1);
}

/** Clear cached tenant access tokens (all apps when `appId` is omitted). */
export function clearTenantAccessTokenCache(appId?: string): void {
  if (appId === undefined) {
    tatCache.clear();
    tatCacheKeysByAppId.clear();
    tatInFlight.clear();
    tatKeyGenerations.clear();
    tatAppGenerations.clear();
    tatGlobalGeneration += 1;
    return;
  }
  tatAppGenerations.set(appId, (tatAppGenerations.get(appId) ?? 0) + 1);
  const keys = tatCacheKeysByAppId.get(appId);
  if (!keys) return;
  for (const key of keys) {
    bumpTatKeyGeneration(key);
  }
  tatCacheKeysByAppId.delete(appId);
}

export interface FetchTenantAccessTokenOptions {
  appId: string;
  appSecret?: string;
  brand?: Brand;
  openApiBaseUrl?: string;
  clientAssertion?: LarkClientAssertionConfig;
  provider?: CachingClientAssertionProvider;
  signal?: AbortSignal;
  timeoutMs?: number;
  redirect?: RequestRedirect;
  forceRefresh?: boolean;
  fetchFn?: typeof fetch;
  now?: () => number;
  /**
   * Independent deadline for the shared TAT flight in the cached path. Unlike
   * per-caller `timeoutMs`, aborting the first caller's race never cancels the
   * shared flight; this bound guarantees a hung upstream still settles and lets
   * a later caller start a recovery exchange. Defaults to
   * {@link TAT_SHARED_FLIGHT_TIMEOUT_MS}. Test-only injection.
   */
  flightTimeoutMs?: number;
}

export interface TenantAccessTokenResult {
  ok: boolean;
  token?: string;
  expiresIn: number;
  body: any;
  httpStatus?: number;
}

/**
 * Parse OAuth `expires_in` per the RFC (seconds). The Lark SDK coerces with
 * `Number(...)`, so numeric strings are accepted; non-numeric / zero / negative
 * values are returned as `undefined` so callers must not cache a fabricated TTL.
 */
function parseOAuthExpiresInSeconds(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : undefined;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

async function exchangeTenantTokenByAssertionOnce(params: {
  appId: string;
  oauthBaseUrl: string;
  aud: string;
  provider: CachingClientAssertionProvider;
  forceRefresh: boolean;
  signal?: AbortSignal;
  fetchFn: typeof fetch;
}): Promise<{ ok: boolean; status: number; body: any; token?: string; expiresIn?: number }> {
  const assertion = await raceAbortSignal(
    params.provider.retrieveToken(params.aud, {
      forceRefresh: params.forceRefresh,
    }),
    params.signal,
  );
  if (!assertion?.value) {
    throw new Error('client assertion token is empty');
  }
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  let url = `${params.oauthBaseUrl}${OAUTH_TOKEN_URI}`;
  if (assertion.targetInfo) {
    url = buildAssertionProxyUrl(assertion.targetInfo, OAUTH_TOKEN_URI);
    headers[X_TARGET_SERVICE] = params.aud;
  }
  const response = await params.fetchFn(url, {
    method: 'POST',
    headers,
    // The body carries the client assertion; a 307/308 would preserve the
    // method and body and replay the credential to the redirect target. Token
    // endpoints never legitimately redirect, so fail closed instead of
    // following a cross-origin redirect.
    redirect: 'error',
    body: JSON.stringify({
      grant_type: GRANT_TYPE_JWT_BEARER,
      client_assertion_type: CLIENT_ASSERTION_TYPE_JWT_BEARER,
      client_assertion: assertion.value,
      client_id: params.appId,
    }),
    ...(params.signal ? { signal: params.signal } : {}),
  });
  const body = await readJsonResponse(response);
  const accessToken = typeof body?.access_token === 'string' && body.access_token ? body.access_token : undefined;
  const expiresIn = parseOAuthExpiresInSeconds(body?.expires_in);
  return {
    ok: response.ok && Boolean(accessToken),
    status: response.status,
    body,
    token: accessToken,
    expiresIn,
  };
}

/**
 * Fetch a tenant access token using either legacy `appSecret` or opt-in
 * `clientAssertion` (`private_key_jwt`).
 */
export async function fetchTenantAccessToken(
  options: FetchTenantAccessTokenOptions,
): Promise<TenantAccessTokenResult> {
  const fetchFn = options.fetchFn ?? fetch;
  const signal = effectiveSignal(options);
  const brand = normalizeBrand(options.brand);

  // Legacy appSecret path: unchanged behavior.
  if (!options.clientAssertion && !options.provider) {
    const openApi = larkHosts(brand, options.openApiBaseUrl).openApi;
    const response = await fetchFn(`${openApi}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: options.appId, app_secret: options.appSecret ?? '' }),
      ...(signal ? { signal } : {}),
      ...(options.redirect ? { redirect: options.redirect } : {}),
    });
    const body = await readJsonResponse(response);
    const token = body?.code === 0 && typeof body?.tenant_access_token === 'string' && body.tenant_access_token
      ? body.tenant_access_token
      : undefined;
    const expiresIn = typeof body?.expire === 'number' && Number.isFinite(body.expire) && body.expire > 0
      ? body.expire
      : 7200;
    return {
      ok: Boolean(token),
      token,
      expiresIn,
      body,
      httpStatus: response.status,
    };
  }

  const now = options.now ?? (() => Date.now());
  const oauthBaseUrl = resolveClientAssertionOauthBaseUrl({
    oauthBaseUrl: options.clientAssertion?.oauthBaseUrl,
    brand,
    openApiBaseUrl: options.openApiBaseUrl,
  });
  const aud = extractAudFromUrl(oauthBaseUrl);
  const provider = options.provider ?? createLarkClientAssertionProvider(options.clientAssertion!, {
    appId: options.appId,
    ...(options.now ? { now: options.now } : {}),
  });

  const useCache = !options.provider;
  const cacheKey = useCache ? tatCacheKey(options.appId, oauthBaseUrl, options.clientAssertion) : undefined;
  const nowMs = now();

  if (cacheKey && !options.forceRefresh) {
    const cached = tatCache.get(cacheKey);
    if (cached && nowMs < cached.refreshAtMs) {
      return {
        ok: true,
        token: cached.token,
        expiresIn: Math.max(1, Math.floor((cached.expiresAtMs - nowMs) / 1000)),
        body: cached.body,
      };
    }
    const existing = tatInFlight.get(cacheKey);
    if (existing) return raceAbortSignal(existing, signal);
  } else if (cacheKey && options.forceRefresh) {
    bumpTatKeyGeneration(cacheKey);
  }

  const startGlobalGen = tatGlobalGeneration;
  const startAppGen = tatAppGenerations.get(options.appId) ?? 0;
  const startKeyGen = cacheKey ? (tatKeyGenerations.get(cacheKey) ?? 0) : 0;
  // Shared cache flights must not bind to Caller 1's AbortSignal (a short-lived
  // caller aborting must not poison concurrent waiters); each waiter races its
  // own `signal` against the shared promise below. The cached flight instead gets
  // its own bounded deadline so a hung upstream always settles and releases the
  // single-flight key for a later recovery exchange.
  let flightTimer: ReturnType<typeof setTimeout> | undefined;
  let flightSignal: AbortSignal | undefined = signal;
  let flightDeadline: Promise<never> | undefined;
  // The raced flight currently occupying the single-flight slot; the deadline
  // timer must only fence the generation while THIS flight is still current.
  let currentFlight: Promise<TenantAccessTokenResult> | undefined;
  if (cacheKey) {
    const flightController = new AbortController();
    const flightTimeoutMs = typeof options.flightTimeoutMs === 'number'
      && Number.isFinite(options.flightTimeoutMs) && options.flightTimeoutMs > 0
      ? Math.floor(options.flightTimeoutMs)
      : TAT_SHARED_FLIGHT_TIMEOUT_MS;
    flightSignal = flightController.signal;
    // The deadline must settle the SHARED flight even when the underlying work
    // ignores AbortSignal and never settles. It also fences the generation so the
    // abandoned execute() cannot populate the cache when it finishes late.
    flightDeadline = new Promise<never>((_resolve, reject) => {
      flightTimer = setTimeout(() => {
        // If this flight was already replaced (clear/forceRefresh/re-register),
        // its stale timer must not bump the NEW generation or delete the NEW
        // map entry — only settle this flight's own deadline/controller.
        if (tatInFlight.get(cacheKey) === currentFlight) {
          bumpTatKeyGeneration(cacheKey);
        }
        flightController.abort(new Error('tenant token flight deadline exceeded'));
        reject(new Error('tenant token flight deadline exceeded'));
      }, flightTimeoutMs);
      flightTimer.unref?.();
    });
  }

  const execute = async (): Promise<TenantAccessTokenResult> => {
    let fetchStartedAt = now();
    let attempt = await exchangeTenantTokenByAssertionOnce({
      appId: options.appId,
      oauthBaseUrl,
      aud,
      provider,
      forceRefresh: options.forceRefresh === true,
      signal: flightSignal,
      fetchFn,
    });

    // Invalidate cached assertion & retry once on token-exchange rejection.
    if (!attempt.ok && isTatAssertionRejection(attempt.status, attempt.body)) {
      provider.invalidate(aud);
      fetchStartedAt = now();
      attempt = await exchangeTenantTokenByAssertionOnce({
        appId: options.appId,
        oauthBaseUrl,
        aud,
        provider,
        forceRefresh: true,
        signal: flightSignal,
        fetchFn,
      });
    }

    if (attempt.ok && attempt.token) {
      const normalizedBody = { code: 0, ...attempt.body };
      const notInvalidated = tatGlobalGeneration === startGlobalGen
        && (tatAppGenerations.get(options.appId) ?? 0) === startAppGen
        && (!cacheKey || (tatKeyGenerations.get(cacheKey) ?? 0) === startKeyGen);
      // Only cache when the endpoint gave a trustworthy positive lifetime; an
      // invalid/zero/missing expires_in must not be fabricated into a 2h entry.
      if (cacheKey && notInvalidated && typeof attempt.expiresIn === 'number' && Number.isFinite(attempt.expiresIn)) {
        const expiresAtMs = fetchStartedAt + attempt.expiresIn * 1000;
        const commitNow = now();
        const refreshAtMs = computeProactiveRefreshAtMs(expiresAtMs, fetchStartedAt, commitNow);
        // A huge seconds value (e.g. "1e308") makes the *1000 conversion Infinity;
        // such a lifetime is not representable and must never create an eternal cache.
        if (Number.isFinite(expiresAtMs) && Number.isFinite(refreshAtMs) && refreshAtMs > commitNow) {
          tatCache.set(cacheKey, {
            token: attempt.token,
            expiresIn: attempt.expiresIn,
            expiresAtMs,
            refreshAtMs,
            body: normalizedBody,
          });
          trackTatKey(options.appId, cacheKey);
        }
      }
      return {
        ok: true,
        token: attempt.token,
        expiresIn: attempt.expiresIn ?? 0,
        body: normalizedBody,
        httpStatus: attempt.status,
      };
    }

    const errorCode = attempt.body?.code ?? (attempt.status === 401 || attempt.status === 403 ? attempt.status : undefined);
    const errorMsg = attempt.body?.error_description ?? attempt.body?.error ?? attempt.body?.msg;
    return {
      ok: false,
      expiresIn: 0,
      body: {
        ...attempt.body,
        ...(errorCode !== undefined ? { code: errorCode } : {}),
        ...(errorMsg !== undefined ? { msg: errorMsg } : {}),
      },
      httpStatus: attempt.status,
    };
  };

  if (!cacheKey) return execute();

  trackTatKey(options.appId, cacheKey);
  const executePromise = execute();
  // The stored single-flight must settle at the deadline even if execute() hangs
  // on a transport that ignores AbortSignal; otherwise the key stays occupied and
  // every later caller joins the same forever-pending promise. The orphaned
  // execute() is fenced by the generation bump performed in the deadline timer.
  const flight = flightDeadline ? Promise.race([executePromise, flightDeadline]) : executePromise;
  currentFlight = flight;
  tatInFlight.set(cacheKey, flight);
  // Attach rejection handlers to BOTH the original flight and the cleanup
  // derived promise: `flight.finally(cleanup)` returns a fresh rejected promise
  // when the flight rejects, and `void` does not handle it (unhandledRejection).
  // `then(cleanup, cleanup)` makes the derived promise resolve on either settle.
  const cleanup = () => {
    if (flightTimer !== undefined) clearTimeout(flightTimer);
    if (tatInFlight.get(cacheKey) === flight) {
      tatInFlight.delete(cacheKey);
    }
  };
  void flight.then(cleanup, cleanup);
  return raceAbortSignal(flight, signal);
}

// ─── Unified OAuth Client Auth (UAT code exchange / refresh / device) ────────

export interface BuildOAuthClientAuthOptions {
  appId: string;
  appSecret?: string;
  brand?: Brand;
  openApiBaseUrl?: string;
  clientAssertion?: LarkClientAssertionConfig;
  provider?: CachingClientAssertionProvider;
  forceRefresh?: boolean;
  /** Optional AbortSignal bounding assertion retrieval. */
  signal?: AbortSignal;
  /** Override API path (defaults to `/open-apis/authen/v2/oauth/token` in secret mode and `/oauth/v3/token` in assertion mode). */
  apiPath?: string;
  /** Override base URL in secret mode (e.g. accounts host for device authorization). */
  secretBaseUrl?: string;
}

export type OAuthClientAuth =
  | {
    mode: 'secret';
    url: string;
    headers: Record<string, string>;
    authParams: { client_secret: string };
  }
  | {
    mode: 'client_assertion';
    url: string;
    headers: Record<string, string>;
    authParams: {
      client_assertion_type: typeof CLIENT_ASSERTION_TYPE_JWT_BEARER;
      client_assertion: string;
    };
    aud: string;
    invalidate: () => void;
  };

/**
 * Build OAuth token-endpoint URL, proxy headers, and client authentication
 * fields for either secret mode (`client_secret`) or client assertion mode
 * (`client_assertion_type` + `client_assertion`, with `targetInfo` proxy routing).
 */
export async function buildOAuthClientAuth(
  options: BuildOAuthClientAuthOptions,
): Promise<OAuthClientAuth> {
  const brand = normalizeBrand(options.brand);
  const effectiveAssertion = options.clientAssertion ?? (options.provider ? undefined : registeredClientAssertionFor(options.appId));
  if (!effectiveAssertion && !options.provider) {
    const base = options.secretBaseUrl ?? larkHosts(brand, options.openApiBaseUrl).openApi;
    const path = options.apiPath ?? '/open-apis/authen/v2/oauth/token';
    return {
      mode: 'secret',
      url: `${base}${path}`,
      headers: {},
      authParams: { client_secret: options.appSecret ?? '' },
    };
  }

  const oauthBaseUrl = resolveClientAssertionOauthBaseUrl({
    oauthBaseUrl: effectiveAssertion?.oauthBaseUrl,
    brand,
    openApiBaseUrl: options.openApiBaseUrl,
  });
  const aud = extractAudFromUrl(oauthBaseUrl);
  const provider = options.provider ?? createLarkClientAssertionProvider(effectiveAssertion!, {
    appId: options.appId,
  });
  const assertion = await raceAbortSignal(
    provider.retrieveToken(aud, {
      forceRefresh: options.forceRefresh === true,
    }),
    options.signal,
  );
  if (!assertion?.value) {
    throw new Error('client assertion token is empty');
  }
  const path = options.apiPath ?? OAUTH_TOKEN_URI;
  const headers: Record<string, string> = {};
  let url = `${oauthBaseUrl}${path}`;
  if (assertion.targetInfo) {
    url = buildAssertionProxyUrl(assertion.targetInfo, path);
    headers[X_TARGET_SERVICE] = aud;
  }
  return {
    mode: 'client_assertion',
    url,
    headers,
    authParams: {
      client_assertion_type: CLIENT_ASSERTION_TYPE_JWT_BEARER,
      client_assertion: assertion.value,
    },
    aud,
    invalidate: () => provider.invalidate(aud),
  };
}

/**
 * Execute an OAuth token POST request (`authorization_code`, `refresh_token`,
 * `device_code`, or `device_authorization`) using {@link buildOAuthClientAuth}.
 * In client assertion mode, invalidates the cached assertion and retries once
 * if the endpoint rejects the client assertion.
 */
export async function postOAuthWithClientAuth<T = any>(params: {
  auth: BuildOAuthClientAuthOptions;
  body: Record<string, string>;
  encoding?: 'json' | 'form';
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
  /** Optional extra headers applied only in secret mode (e.g. Basic auth for device_authorization). */
  secretHeaders?: Record<string, string>;
  /** Omit `client_secret` from body in secret mode (e.g. when sent via Basic header). */
  omitSecretBodyField?: boolean;
}): Promise<{ ok: boolean; status: number; body: T }> {
  const fetchFn = params.fetchFn ?? fetch;
  const encoding = params.encoding ?? 'json';

  const sendOnce = async (forceRefresh: boolean): Promise<{ ok: boolean; status: number; body: T; auth: OAuthClientAuth }> => {
    const clientAuth = await buildOAuthClientAuth({ ...params.auth, signal: params.signal, forceRefresh });
    const mergedBody: Record<string, string> = clientAuth.mode === 'secret'
      ? { ...params.body, ...(params.omitSecretBodyField ? {} : clientAuth.authParams) }
      : { ...params.body, ...clientAuth.authParams };
    const headers: Record<string, string> = {
      'Content-Type': encoding === 'form' ? 'application/x-www-form-urlencoded' : 'application/json',
      ...(clientAuth.mode === 'secret' ? params.secretHeaders : undefined),
      ...clientAuth.headers,
    };
    const response = await fetchFn(clientAuth.url, {
      method: 'POST',
      headers,
      body: encoding === 'form' ? new URLSearchParams(mergedBody) : JSON.stringify(mergedBody),
      // Assertion/UAT bodies carry credentials; never replay them across a
      // 307/308 redirect to another origin. Secret mode keeps legacy follow.
      ...(clientAuth.mode === 'client_assertion' ? { redirect: 'error' as const } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
    });
    const body = await readJsonResponse(response) as T;
    return { ok: response.ok, status: response.status, body, auth: clientAuth };
  };

  let attempt = await sendOnce(false);
  if (attempt.auth.mode === 'client_assertion' && (!attempt.ok || (attempt.body as any)?.error) && isUatAssertionRejection(attempt.status, attempt.body)) {
    attempt.auth.invalidate();
    attempt = await sendOnce(true);
  }
  return { ok: attempt.ok, status: attempt.status, body: attempt.body };
}
