/**
 * Strict parsing and brand-scoped layering for Lark/Feishu OpenAPI origins.
 *
 * This module deliberately has no runtime imports: both global-config and
 * lark-hosts use it, so it must not become a configuration/module-cycle edge.
 */

export type OpenApiBaseUrlBrand = 'feishu' | 'lark';

export interface LarkOpenApiBaseUrls {
  feishu?: string;
  lark?: string;
}

export const DEFAULT_OPEN_API_BASE_URLS: Readonly<Record<OpenApiBaseUrlBrand, string>> = {
  feishu: 'https://open.feishu.cn',
  lark: 'https://open.larksuite.com',
};

export function openApiBaseUrlEnvVar(brand: OpenApiBaseUrlBrand): 'BOTMUX_FEISHU_OPEN_API_BASE_URL' | 'BOTMUX_LARK_OPEN_API_BASE_URL' {
  return brand === 'lark' ? 'BOTMUX_LARK_OPEN_API_BASE_URL' : 'BOTMUX_FEISHU_OPEN_API_BASE_URL';
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1';
}

/**
 * Normalize an OpenAPI base URL to an origin, or throw for any non-origin input.
 *
 * Only HTTPS is accepted, except for exact loopback hosts where HTTP supports
 * local reverse proxies and tests. Whitespace/control characters, credentials,
 * paths (apart from one trailing `/`), query strings and fragments are rejected.
 * The parser's origin rendering canonicalizes host casing and default ports.
 */
export function normalizeOpenApiBaseUrl(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) throw new Error('OpenAPI base URL must be a non-empty string');
  if (/[\s\p{Cc}]/u.test(raw)) throw new Error('OpenAPI base URL must not contain whitespace or control characters');
  // Check the raw path before URL normalization: `/.` would otherwise collapse
  // to `/` and accidentally turn a non-origin input into an accepted origin.
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\/?#]+\/?$/.test(raw)) {
    throw new Error('OpenAPI base URL must be an origin without path, query or fragment');
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('OpenAPI base URL is not a valid URL');
  }
  if (url.username || url.password) throw new Error('OpenAPI base URL must not contain userinfo');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHostname(url.hostname))) {
    throw new Error('OpenAPI base URL must use HTTPS (HTTP is allowed only for loopback hosts)');
  }
  if (url.pathname !== '/' || url.search || url.hash || !url.hostname) {
    throw new Error('OpenAPI base URL must be an origin without path, query or fragment');
  }
  return url.origin;
}

export interface OpenApiBaseUrlLayers {
  /** Single-Bot bots.json override. */
  bot?: string;
  /** Brand-specific environment override. */
  env?: string;
  /** User-owned machine config override. */
  user?: string;
  /** Platform-provided default, already gated on an active platform binding. */
  platform?: string;
}

/** Highest precedence first; every caller gets the same five-level policy. */
export function resolveOpenApiBaseUrl(brand: OpenApiBaseUrlBrand, layers: OpenApiBaseUrlLayers = {}): string {
  return layers.bot ?? layers.env ?? layers.user ?? layers.platform ?? DEFAULT_OPEN_API_BASE_URLS[brand];
}

export function isOfficialOpenApiOrigin(origin: string): boolean {
  return origin === DEFAULT_OPEN_API_BASE_URLS.feishu || origin === DEFAULT_OPEN_API_BASE_URLS.lark;
}

/**
 * Actionable error for the currently-unsupported `clientAssertion` + custom
 * OpenAPI base combination. The Lark SDK maps the official domains to separate
 * accounts.* OAuth bases and derives the assertion aud from them; a private
 * gateway needs an explicit `oauthBaseUrl` plus matching aud/provider, which
 * the config model does not provide yet. Fail at the config/startup boundary
 * instead of reaching the SDK's runtime "oauthBaseUrl is not configured" or a
 * token-domain/scope-domain mismatch.
 */
export const CLIENT_ASSERTION_CUSTOM_BASE_UNSUPPORTED_MESSAGE =
  'clientAssertion（无密钥客户端断言）与自定义 OpenAPI 基址组合时必须显式配置 clientAssertion.oauthBaseUrl：' +
  '未配置 oauthBaseUrl 时仅支持官方域名（open.feishu.cn / open.larksuite.com）。' +
  '请补充 clientAssertion.oauthBaseUrl、改用 larkAppId/larkAppSecret 凭证，或移除该 Bot 的自定义 OpenAPI 基址。';

/**
 * Whether a bot using an active clientAssertion credential is pointed at a
 * non-official OpenAPI origin (private gateway / loopback proxy) without an
 * explicit `oauthBaseUrl`. Invalid base strings are left to the strict OpenAPI
 * base validation to reject.
 */
export function isUnsupportedClientAssertionBaseCombo(
  clientAssertionActive: boolean,
  openApiBaseUrl?: unknown,
  hasOauthBaseUrl = false,
): boolean {
  if (!clientAssertionActive || hasOauthBaseUrl) return false;
  if (typeof openApiBaseUrl !== 'string' || !openApiBaseUrl.trim()) return false;
  try {
    return !isOfficialOpenApiOrigin(normalizeOpenApiBaseUrl(openApiBaseUrl));
  } catch {
    return false;
  }
}

/** Throws {@link CLIENT_ASSERTION_CUSTOM_BASE_UNSUPPORTED_MESSAGE} for the unsupported combo. */
export function assertClientAssertionCustomBaseSupported(input: {
  clientAssertionActive: boolean;
  openApiBaseUrl?: unknown;
  hasOauthBaseUrl?: boolean;
}): void {
  if (isUnsupportedClientAssertionBaseCombo(
    input.clientAssertionActive,
    input.openApiBaseUrl,
    input.hasOauthBaseUrl === true,
  )) {
    throw new Error(CLIENT_ASSERTION_CUSTOM_BASE_UNSUPPORTED_MESSAGE);
  }
}
