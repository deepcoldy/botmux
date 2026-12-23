/**
 * Security-only canonical form for hosted Lark request paths. Callers must keep
 * using the original URL for I/O: decoding here must never rewrite a business
 * path that is forwarded upstream.
 *
 * The input is a WHATWG URL pathname. Raw encoded separators are always
 * ambiguous; one strict decode then catches encoded spellings of credential
 * endpoints and dot-segment traversal. Any percent sign left after that decode
 * is rejected rather than attempting to guess how many times downstream proxies
 * may decode it (double encoding is therefore fail-closed too).
 */
const CREDENTIAL_EXCHANGE_PATHS = new Set([
  '/oauth/v3/token',
  '/open-apis/auth/v3/tenant_access_token/internal',
  '/open-apis/auth/v3/tenant_access_token',
  '/open-apis/auth/v3/app_access_token/internal',
  '/open-apis/auth/v3/app_access_token',
  '/open-apis/authen/v1/access_token',
  '/open-apis/authen/v1/refresh_access_token',
  '/open-apis/authen/v1/oidc/access_token',
  '/open-apis/authen/v1/oidc/refresh_access_token',
  '/open-apis/authen/v2/oauth/token',
]);

/** Returns undefined for every malformed, ambiguous, non-OpenAPI or token path. */
export function canonicalHostedLarkOpenApiPathname(pathname: string): string | undefined {
  if (!pathname.startsWith('/') || pathname.includes('\\') || /%2f|%5c/i.test(pathname)) return undefined;
  try {
    const decoded = decodeURIComponent(pathname);
    // '?' and '#' would change URL structure if decoded before parsing. Controls,
    // whitespace and backslashes are likewise never valid canonical path bytes.
    if (decoded.includes('%') || /[\\\x00-\x20\x7f?#]/.test(decoded)) return undefined;
    const canonical = new URL(decoded, 'https://open.feishu.cn').pathname;
    // Credential namespaces have no parameterized resource IDs. Reject every
    // percent escape there, including lookalike paths that do not decode to an
    // exact denylist entry; no legitimate SDK call needs that ambiguity.
    if (/^\/open-apis\/(?:auth|authen)\//.test(canonical) && pathname.includes('%')) return undefined;
    if (CREDENTIAL_EXCHANGE_PATHS.has(canonical) || !canonical.startsWith('/open-apis/')
      || canonical.includes('\\') || /%2f|%5c/i.test(canonical)) return undefined;
    return canonical;
  } catch {
    // Malformed percent escapes, invalid UTF-8 and overlong encodings all land here.
    return undefined;
  }
}
