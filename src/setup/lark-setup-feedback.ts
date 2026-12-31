/**
 * Pure, browser-safe classification, redaction, and user-facing feedback for
 * Feishu / Lark manual setup and credential verification failures.
 *
 * Security boundaries:
 * - Never echo `appSecret`, Bearer/Basic credentials, tenant/user/hosted tokens,
 *   JWTs, raw HTTP responses, or proxy addresses into messages, details, or logs.
 * - Network/proxy/TLS/DNS/gateway failures never pass raw error text through;
 *   they expose only allowlisted subtypes, HTTP status codes, and POSIX error codes.
 */
import {
  LARK_CODE_BOT_ABILITY_NOT_ACTIVATED,
  LARK_CODE_BOT_NOT_ENABLED,
  LARK_CODE_PLATFORM_POLICY_DENIED,
} from '../im/lark/lark-errors.js';

export type LarkSetupBrand = 'feishu' | 'lark';
export type LarkSetupLocale = 'zh' | 'en';

export type LarkCredentialFailureKind =
  | 'invalid_credentials'
  | 'bot_feature_disabled'
  | 'platform_policy'
  | 'api_refused'
  | 'network'
  | 'unknown';

export type LarkNetworkFailureSubtype =
  | 'timeout'
  | 'proxy'
  | 'tls'
  | 'dns'
  | 'gateway'
  | 'connection';

export const MANUAL_LARK_SETUP_ERRORS = {
  invalidCredentials: 'credential_validation_failed',
  botFeatureDisabled: 'bot_feature_disabled',
  platformPolicy: 'platform_policy',
  apiRefused: 'api_refused',
  network: 'network_error',
  unknown: 'manual_connect_failed',
} as const;

export type ManualLarkSetupErrorCode =
  (typeof MANUAL_LARK_SETUP_ERRORS)[keyof typeof MANUAL_LARK_SETUP_ERRORS];

export interface LarkSetupFailureInfo {
  kind: LarkCredentialFailureKind;
  brand?: LarkSetupBrand;
  apiCode?: number;
  detail?: string;
  networkSubtype?: LarkNetworkFailureSubtype;
  httpStatus?: number;
  posixCode?: string;
  budgetMs?: number;
  nonJsonResponse?: boolean;
}

const INVALID_CREDENTIAL_API_CODES: ReadonlySet<number> = new Set([
  10003,
  10012,
  99991663,
]);

const BOT_FEATURE_DISABLED_API_CODES: ReadonlySet<number> = new Set([
  LARK_CODE_BOT_NOT_ENABLED,
  LARK_CODE_BOT_ABILITY_NOT_ACTIVATED,
]);

const SAFE_POSIX_CODE_RE =
  /^(?:E(?:CONNREFUSED|CONNRESET|TIMEDOUT|NOTFOUND|HOSTUNREACH|NETUNREACH|PIPE|CONNABORTED|AI_[A-Z0-9_]+)|UND_ERR_[A-Z0-9_]+)$/;

const SAFE_HOSTED_PROXY_ERROR_CODES: ReadonlySet<string> = new Set([
  'upstream_unavailable',
  'upstream_bad_gateway',
  'upstream_timeout',
  'proxy_rate_limited',
  'proxy_error',
  'device_flow_unsupported',
  'denied',
  'rate_limited',
  'bad_gateway',
  'service_unavailable',
  'gateway_timeout',
  'timeout',
  'unavailable',
  'unauthorized',
  'forbidden',
]);

const SAFE_TIMEOUT_DETAIL_RE = /^timeout \(>\d{1,7}ms\)$/;

const TIMEOUT_PATTERN =
  /ETIMEDOUT|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT|ERR_TIMED_OUT|ECONNABORTED|TimeoutError|AbortError|\btimed out\b/i;
const PROXY_PATTERN =
  /ERR_PROXY_|PROXY_CONNECTION|UND_ERR_PROXY|proxy\s+(?:auth|connect|error|failed|refused|tunnel|server)|tunneling socket/i;
const TLS_PATTERN =
  /CERT_|ERR_TLS_|ERR_SSL_|SELF_SIGNED|UNABLE_TO_VERIFY|DEPTH_ZERO_SELF_SIGNED|ERR_CERT_|SSL handshake|\bTLS\b|certificate/i;
const DNS_PATTERN =
  /ENOTFOUND|EAI_[A-Z0-9_]+|ERR_NAME_NOT_RESOLVED|getaddrinfo/i;
const CONNECTION_PATTERN =
  /ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|EPIPE|UND_ERR_|net::ERR_|fetch failed|socket hang up|network/i;

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]+/g;
const MAX_SANITIZED_TEXT_LEN = 160;

const IPV4_OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const IPV4_WITH_OPTIONAL_PORT_RE = new RegExp(
  `(?<![A-Za-z0-9_.])(?:${IPV4_OCTET}\\.){3}${IPV4_OCTET}(?::\\d{1,5})?(?![A-Za-z0-9_]|\\.[A-Za-z0-9_])`,
  'g',
);
const BRACKETED_IPV6_RE =
  /\[(?:[0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F.:]*(?:%[A-Za-z0-9._-]+)?\](?::\d{1,5})?/g;
const BARE_IPV6_RE = new RegExp(
  '(?<![A-Za-z0-9_:])(?:'
    + '(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}'
    + `|(?:[0-9a-fA-F]{1,4}:){6}(?:${IPV4_OCTET}\\.){3}${IPV4_OCTET}`
    + `|(?:[0-9a-fA-F]{1,4}:){1,6}:(?:(?:[0-9a-fA-F]{1,4}:){0,5}(?:(?:${IPV4_OCTET}\\.){3}${IPV4_OCTET}|[0-9a-fA-F]{1,4}))?`
    + `|::(?:(?:[0-9a-fA-F]{1,4}:){0,5}(?:(?:${IPV4_OCTET}\\.){3}${IPV4_OCTET}|[0-9a-fA-F]{1,4}))?`
    + ')(?:%[A-Za-z0-9._-]+)?(?![A-Za-z0-9_]|:[0-9a-fA-F:])',
  'g',
);
const SINGLE_LABEL_HOST_PORT_RE =
  /(?<![A-Za-z0-9_@.:/-])([a-z][a-z0-9_-]{1,62}):(\d{2,5})(?![A-Za-z0-9_:-]|\.[A-Za-z0-9_-])/gi;
const NON_HOST_COLON_LABELS: ReadonlySet<string> = new Set([
  'code', 'errcode', 'status', 'errno', 'http', 'https', 'line', 'col', 'column',
  'step', 'retry', 'attempt', 'timeout', 'ms', 'pid', 'id', 'uid', 'gid',
  'version', 'port', 'count', 'index', 'size', 'len', 'length', 'limit',
  'offset', 'max', 'min', 'ttl', 'expire', 'expires',
]);
const BARE_HOSTNAME_TLDS: ReadonlySet<string> = new Set([
  'com', 'net', 'org', 'io', 'co', 'cn', 'ai', 'app', 'dev', 'cloud', 'edu',
  'gov', 'info', 'biz', 'me', 'uk', 'de', 'jp', 'sg', 'hk', 'tw', 'us', 'eu',
  'fr', 'au', 'ca', 'kr', 'in', 'ru', 'br', 'nl', 'ch', 'se', 'xyz', 'top',
  'site', 'online', 'tech', 'run', 'gg', 'cc', 'tv', 'pro', 'int',
  'local', 'localhost', 'internal', 'invalid', 'example', 'test', 'corp', 'lan',
  'home', 'arpa', 'intranet', 'private', 'proxy', 'localdomain', 'svc',
  'cluster', 'mesh', 'vpc', 'intra', 'office', 'dmz', 'edge', 'prod', 'staging',
]);
const BARE_DOTTED_HOST_RE =
  /(?<![A-Za-z0-9_:/.-])((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24})(?![A-Za-z0-9_:-]|\.[A-Za-z0-9_-])/gi;
const INFRASTRUCTURE_HOST_LABEL_RE =
  /^(?:proxy|gateway|upstream|forwarder|relay|tunnel|egress|ingress|firewall|waf|loadbalancer|lb|router|edge|nat|dns|vpn)(?:[-_]|$)/i;
const PROXY_NAMED_SINGLE_HOST_RE =
  /(?<![A-Za-z0-9_.-])((?:[a-z0-9]+[-_])+proxy(?:[-_][a-z0-9]+)*|proxy(?:[-_][a-z0-9]+|\d+))(?![A-Za-z0-9_-]|\.[A-Za-z0-9_-])/gi;
const NON_HOST_PROXY_KEYS: ReadonlySet<string> = new Set([
  'proxy', 'gateway', 'upstream', 'host', 'server', 'endpoint',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'proxy_host', 'proxy-host', 'proxy_server', 'proxy-server',
  'proxy_addr', 'proxy-addr', 'proxy_url', 'proxy-url',
  'proxy_port', 'proxy-port', 'proxy_auth', 'proxy-auth',
  'proxy_connection', 'proxy-connection', 'proxy-authorization',
  ...SAFE_HOSTED_PROXY_ERROR_CODES,
]);
const HOST_KV_RE =
  /\b(proxy_host|proxy-host|proxy_server|proxy-server|proxy_addr|proxy-addr|http_proxy|https_proxy|all_proxy|no_proxy|hostname|proxy|host|upstream|gateway|endpoint)\s*=\s*("[^"]*"|'[^']*'|[^\s,;)\]}]+)/gi;
const CONTEXTUAL_HOST_AFTER_RE =
  /\b(proxy_host|proxy-host|proxy_server|proxy-server|proxy_addr|proxy-addr|proxy|connect(?:ing|ed)?(?:\s+to)?|via|through|tunnel(?:ing)?(?:\s+to)?|upstream|gateway|host|resolve|resolving|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH)(\s*:\s*|\s+)((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]{2,24})(?![A-Za-z0-9_-]|\.[A-Za-z0-9_-])/gi;
const CONTEXTUAL_HOST_BEFORE_RE =
  /(?<![A-Za-z0-9_.-])((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,24})(\s+(?:unreachable|refused|timed\s+out))\b/gi;
const NON_HOST_PROSE_WORDS: ReadonlySet<string> = new Set([
  'feishu', 'lark', 'open', 'api', 'app', 'bot', 'server', 'service', 'platform',
  'network', 'internet', 'proxy', 'gateway', 'upstream', 'endpoint', 'host',
  'target', 'remote', 'client', 'socket', 'port', 'tls', 'ssl', 'http', 'https',
  'dns', 'the', 'a', 'an', 'this', 'that', 'your', 'our', 'my', 'to', 'from',
  'for', 'with', 'by', 'at', 'in', 'on', 'of', 'due', 'not', 'no', 'is', 'was',
  'were', 'be', 'failed', 'fail', 'error', 'refused', 'rejected', 'denied',
  'timeout', 'timed', 'reset', 'closed', 'aborted', 'unreachable', 'unavailable',
  'required', 'auth', 'authentication', 'authorization', 'connection', 'connect',
  'connecting', 'tunnel', 'tunneling', 'certificate', 'handshake', 'policy',
  'security', 'status', 'code', 'invalid', 'unknown', 'unexpected', 'response',
  'request', 'check', 'retry', 'again', 'and', 'or', 'but',
  ...SAFE_HOSTED_PROXY_ERROR_CODES,
]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Allowlist machine-readable hosted proxy error codes so arbitrary upstream
 * `x-botmux-proxy-error` text (including single-label proxy hostnames, bare
 * FQDNs, and IPs) is never echoed.
 */
export function sanitizeHostedProxyErrorCode(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = raw.trim().toLowerCase();
  if (!normalized || !SAFE_HOSTED_PROXY_ERROR_CODES.has(normalized)) return undefined;
  return normalized;
}

/**
 * Reduce network failure details to strictly allowlisted tokens (HTTP status,
 * POSIX code, timeout budget, or allowlisted hosted proxy error code).
 */
export function sanitizeLarkNetworkDetail(
  detail: string | undefined,
  opts: {
    networkSubtype?: LarkNetworkFailureSubtype;
    httpStatus?: number;
    posixCode?: string;
    budgetMs?: number;
  } = {},
): string | undefined {
  if (opts.httpStatus !== undefined && isGatewayOrProxyHttpStatus(opts.httpStatus)) {
    return `HTTP ${opts.httpStatus}`;
  }
  if (opts.networkSubtype === 'proxy') {
    return sanitizeHostedProxyErrorCode(detail) ?? 'proxy_error';
  }
  if (opts.posixCode && SAFE_POSIX_CODE_RE.test(opts.posixCode)) {
    return opts.posixCode;
  }
  if (opts.networkSubtype === 'timeout') {
    if (typeof opts.budgetMs === 'number' && Number.isFinite(opts.budgetMs) && opts.budgetMs > 0) {
      return `timeout (>${opts.budgetMs}ms)`;
    }
    if (typeof detail === 'string' && SAFE_TIMEOUT_DETAIL_RE.test(detail.trim())) {
      return detail.trim();
    }
    return 'timeout';
  }
  if (typeof detail === 'string') {
    const trimmed = detail.trim();
    if (SAFE_POSIX_CODE_RE.test(trimmed)) return trimmed;
    const proxyCode = sanitizeHostedProxyErrorCode(trimmed);
    if (proxyCode) return proxyCode;
  }
  if (opts.networkSubtype === 'tls') return 'tls_error';
  if (opts.networkSubtype === 'dns') return 'dns_error';
  return undefined;
}

/**
 * Network-class HTTP statuses: proxy auth (407), request timeout (408), and
 * upstream gateway failures (5xx).
 */
export function isGatewayOrProxyHttpStatus(status: number | undefined): boolean {
  return status === 407 || status === 408 || (typeof status === 'number' && status >= 500 && status <= 599);
}

/**
 * Strip secrets, tokens, URLs/proxy addresses, bare hostnames, IPv4/IPv6
 * literals, HTML tags, and control characters from diagnostic text before
 * surfacing to users or logs.
 */
export function sanitizeLarkSetupText(
  raw: string,
  secrets: readonly (string | undefined)[] = [],
): string {
  if (typeof raw !== 'string' || !raw) return '';
  let text = raw;
  for (const secret of secrets) {
    if (typeof secret !== 'string') continue;
    const trimmed = secret.trim();
    if (!trimmed) continue;
    if (trimmed.length >= 6) {
      text = text.split(trimmed).join('[REDACTED]');
    } else {
      const pattern = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(trimmed)}(?![A-Za-z0-9_])`, 'g');
      text = text.replace(pattern, '[REDACTED]');
    }
  }
  text = text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\bBasic\s+[A-Za-z0-9+/=]+/gi, 'Basic [REDACTED]')
    .replace(
      /\b(app_secret|client_secret|tenant_access_token|app_access_token|user_access_token|access_token|refresh_token|authorization|proxy-authorization)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;)\]}]+)/gi,
      '$1=[REDACTED]',
    )
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, '[REDACTED]')
    .replace(/\bhbt[-_][A-Za-z0-9._-]{6,}\b/g, '[REDACTED]')
    .replace(/\b[tu]-[A-Za-z0-9]{12,}\b/g, '[REDACTED]')
    .replace(/\b(?:https?|socks(?:4a?|5h?)?):\/\/[^\s,;'")\]}>]+/gi, '[REDACTED_URL]')
    .replace(/\b[^\s:@/]+:[^\s@/]+@(?:\[[0-9a-fA-F:]+(?:%[A-Za-z0-9._-]+)?\]|[A-Za-z0-9.-]+)(?::\d+)?(?![A-Za-z0-9_.-])/g, '[REDACTED_HOST]')
    .replace(BRACKETED_IPV6_RE, '[REDACTED_ADDR]')
    .replace(BARE_IPV6_RE, '[REDACTED_ADDR]')
    .replace(IPV4_WITH_OPTIONAL_PORT_RE, '[REDACTED_ADDR]')
    .replace(/\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}:\d{1,5}\b/gi, '[REDACTED_HOST]')
    .replace(SINGLE_LABEL_HOST_PORT_RE, (full, host: string, port: string) => {
      const portNum = Number(port);
      if (portNum < 1 || portNum > 65535 || NON_HOST_COLON_LABELS.has(host.toLowerCase())) {
        return full;
      }
      return '[REDACTED_HOST]';
    })
    .replace(HOST_KV_RE, '$1=[REDACTED_HOST]')
    .replace(BARE_DOTTED_HOST_RE, (full, host: string) => {
      const lower = host.toLowerCase();
      const tld = lower.slice(lower.lastIndexOf('.') + 1);
      const labels = lower.split('.');
      const infrastructureLabel = labels.some(label => INFRASTRUCTURE_HOST_LABEL_RE.test(label));
      if (BARE_HOSTNAME_TLDS.has(tld) || lower.includes('-') || infrastructureLabel) {
        return '[REDACTED_HOST]';
      }
      return full;
    })
    .replace(PROXY_NAMED_SINGLE_HOST_RE, (full, token: string) => (
      NON_HOST_PROXY_KEYS.has(token.toLowerCase()) ? full : '[REDACTED_HOST]'
    ))
    .replace(CONTEXTUAL_HOST_AFTER_RE, (full, prefix: string, sep: string, candidate: string) => {
      if (NON_HOST_PROSE_WORDS.has(candidate.toLowerCase())) return full;
      return `${prefix}${sep}[REDACTED_HOST]`;
    })
    .replace(CONTEXTUAL_HOST_BEFORE_RE, (full, candidate: string, suffix: string) => {
      if (NON_HOST_PROSE_WORDS.has(candidate.toLowerCase())) return full;
      return `[REDACTED_HOST]${suffix}`;
    })
    .replace(/\blocalhost\b/gi, '[REDACTED_HOST]')
    .replace(/<[^>]{1,120}>/g, ' ')
    .replace(CONTROL_CHAR_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length > MAX_SANITIZED_TEXT_LEN) {
    return `${text.slice(0, MAX_SANITIZED_TEXT_LEN - 1).trimEnd()}…`;
  }
  return text;
}

interface ExtractedErrorSignals {
  combined: string;
  httpStatus?: number;
  posixCode?: string;
}

function extractErrorSignals(err: unknown, overrideHttpStatus?: number): ExtractedErrorSignals {
  const parts: string[] = [];
  let httpStatus = typeof overrideHttpStatus === 'number' && Number.isFinite(overrideHttpStatus)
    ? overrideHttpStatus
    : undefined;
  let posixCode: string | undefined;
  const visited = new Set<unknown>();
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current !== null && current !== undefined && !visited.has(current); depth += 1) {
    visited.add(current);
    if (typeof current === 'string') {
      parts.push(current);
      break;
    }
    if (typeof current !== 'object') break;
    const rec = current as Record<string, unknown>;
    if (typeof rec.name === 'string' && rec.name) parts.push(rec.name);
    if (typeof rec.code === 'string' && rec.code) {
      parts.push(rec.code);
      if (!posixCode && SAFE_POSIX_CODE_RE.test(rec.code)) posixCode = rec.code;
    }
    if (typeof rec.message === 'string' && rec.message) parts.push(rec.message);
    if (httpStatus === undefined) {
      const response = rec.response && typeof rec.response === 'object'
        ? rec.response as Record<string, unknown>
        : undefined;
      const statusCandidate = rec.httpStatus ?? response?.status ?? rec.status;
      if (typeof statusCandidate === 'number' && Number.isFinite(statusCandidate)) {
        httpStatus = statusCandidate;
      }
    }
    current = rec.cause;
  }
  return {
    combined: parts.join(' '),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(posixCode ? { posixCode } : {}),
  };
}

export function isNetworkLikeError(err: unknown, opts?: { isAbort?: boolean; httpStatus?: number }): boolean {
  if (opts?.isAbort) return true;
  const signals = extractErrorSignals(err, opts?.httpStatus);
  if (isGatewayOrProxyHttpStatus(signals.httpStatus)) return true;
  return TIMEOUT_PATTERN.test(signals.combined)
    || PROXY_PATTERN.test(signals.combined)
    || TLS_PATTERN.test(signals.combined)
    || DNS_PATTERN.test(signals.combined)
    || CONNECTION_PATTERN.test(signals.combined);
}

/**
 * Classify a transport/proxy/TLS/DNS/gateway error without ever echoing raw
 * error strings, hostnames, IPs, or proxy URLs.
 */
export function classifyLarkNetworkError(
  err: unknown,
  opts: { isAbort?: boolean; httpStatus?: number; budgetMs?: number } = {},
): { subtype: LarkNetworkFailureSubtype; httpStatus?: number; posixCode?: string; detail?: string } {
  const signals = extractErrorSignals(err, opts.httpStatus);
  const { combined, httpStatus, posixCode } = signals;

  if (opts.isAbort || httpStatus === 408 || TIMEOUT_PATTERN.test(combined)) {
    const fromHttp408 = httpStatus === 408 && !opts.isAbort;
    return {
      subtype: 'timeout',
      ...(httpStatus === 408 ? { httpStatus: 408 } : {}),
      ...(posixCode ? { posixCode } : {}),
      detail: fromHttp408
        ? 'HTTP 408'
        : (opts.budgetMs ? `timeout (>${opts.budgetMs}ms)` : (posixCode ?? 'timeout')),
    };
  }
  if (httpStatus === 407 || PROXY_PATTERN.test(combined)) {
    return {
      subtype: 'proxy',
      ...(httpStatus === 407 ? { httpStatus: 407 } : {}),
      detail: httpStatus === 407 ? 'HTTP 407' : 'proxy_error',
    };
  }
  if (TLS_PATTERN.test(combined)) {
    return { subtype: 'tls', detail: 'tls_error' };
  }
  if (DNS_PATTERN.test(combined)) {
    return {
      subtype: 'dns',
      ...(posixCode ? { posixCode } : {}),
      detail: posixCode ?? 'dns_error',
    };
  }
  if (typeof httpStatus === 'number' && httpStatus >= 500 && httpStatus <= 599) {
    return {
      subtype: 'gateway',
      httpStatus,
      detail: `HTTP ${httpStatus}`,
    };
  }
  return {
    subtype: 'connection',
    ...(posixCode ? { posixCode } : {}),
    detail: posixCode ?? 'network_error',
  };
}

function serviceName(brand: LarkSetupBrand | undefined, locale: LarkSetupLocale): string {
  if (brand === 'lark') return 'Lark';
  return locale === 'en' ? 'Feishu' : '飞书';
}

/**
 * Format a clear, localized reason and safe actionable next step for a manual
 * Feishu/Lark setup or credential check failure.
 */
export function formatLarkSetupFailureFeedback(
  info: LarkSetupFailureInfo,
  locale: LarkSetupLocale = 'zh',
): string {
  const service = serviceName(info.brand, locale);
  if (locale === 'en') {
    switch (info.kind) {
      case 'invalid_credentials': {
        const codePart = info.apiCode !== undefined ? ` (code=${info.apiCode})` : '';
        return `${service} rejected the App ID or App Secret${codePart}. Verify App ID, App Secret, and region (Feishu vs. Lark International) in the Developer Console, then try again.`;
      }
      case 'bot_feature_disabled': {
        const codePart = info.apiCode !== undefined ? ` (code=${info.apiCode})` : '';
        return `The Bot capability is not enabled for this app${codePart} — no need to re-enter credentials. Open the ${service} Developer Console, enable Bot under App Features, publish a version, and retry.`;
      }
      case 'platform_policy': {
        const codePart = info.apiCode !== undefined ? ` (code=${info.apiCode})` : '';
        return `${service} blocked this app due to a platform or organization security policy${codePart}, not wrong credentials. Check app status/availability or contact your organization admin, then retry.`;
      }
      case 'api_refused': {
        const detail = info.detail || (info.apiCode !== undefined ? `code=${info.apiCode}` : 'unknown');
        return `${service} refused the connection (${detail}). Check the app status, region (Feishu vs. Lark International), and Developer Console settings before retrying.`;
      }
      case 'network': {
        switch (info.networkSubtype) {
          case 'timeout': {
            const timeoutPart = info.budgetMs ? ` (>${info.budgetMs}ms)` : '';
            const statusPart = info.httpStatus === 408 ? ` (HTTP ${info.httpStatus})` : '';
            return `Timed out connecting to ${service}${timeoutPart}${statusPart} — not a credential error. Check your network, firewall, or proxy settings and retry.`;
          }
          case 'proxy': {
            const statusPart = info.httpStatus === 407 ? ' (HTTP 407 proxy authentication required)' : '';
            return `Could not reach ${service} through the proxy${statusPart} — not a credential error. Check your HTTP/HTTPS proxy settings or bypass rules and retry.`;
          }
          case 'tls':
            return `TLS certificate verification failed when connecting to ${service} — not a credential error. Check your system clock, corporate root certificates, or proxy TLS settings and retry.`;
          case 'dns': {
            const codePart = info.posixCode ? ` (${info.posixCode})` : '';
            return `Could not resolve the ${service} API host${codePart} — not a credential error. Check DNS, network connectivity, or region selection and retry.`;
          }
          case 'gateway': {
            const statusPart = info.httpStatus !== undefined ? ` (HTTP ${info.httpStatus})` : '';
            return `${service} or an upstream gateway is temporarily unavailable${statusPart} — not a credential error. Check proxy/network status and retry shortly.`;
          }
          default: {
            const codePart = info.posixCode ? ` (${info.posixCode})` : '';
            return `Could not reach ${service}${codePart} — not a credential error. Check your network, firewall, or proxy settings and retry.`;
          }
        }
      }
      default: {
        if (info.nonJsonResponse) {
          const statusPart = info.httpStatus !== undefined ? ` (HTTP ${info.httpStatus})` : '';
          return `Received an unexpected non-JSON response from ${service}${statusPart}. Check your proxy, network gateway, or custom OpenAPI URL and retry.`;
        }
        return `Could not complete ${service} connection verification. Check your app configuration and network, then retry.`;
      }
    }
  }

  switch (info.kind) {
    case 'invalid_credentials': {
      const codePart = info.apiCode !== undefined ? `（code=${info.apiCode}）` : '';
      return `App ID 或 App Secret 无效${codePart}。请核对${service}开放平台「凭证与基础信息」中的凭据，并确认应用区域（飞书 / Lark 国际版）未选错后重试。`;
    }
    case 'bot_feature_disabled': {
      const codePart = info.apiCode !== undefined ? `（code=${info.apiCode}）` : '';
      return `该应用尚未启用机器人能力${codePart}，无需重填凭据。请前往${service}开发者后台「添加应用能力 → 机器人」开启并发布应用版本后重试。`;
    }
    case 'platform_policy': {
      const codePart = info.apiCode !== undefined ? `（code=${info.apiCode}）` : '';
      return `${service}平台或企业安全策略拦截了此应用接入${codePart}，并非凭据填错。请检查应用状态、可用范围或联系企业管理员放行后重试。`;
    }
    case 'api_refused': {
      const detail = info.detail || (info.apiCode !== undefined ? `code=${info.apiCode}` : '未知错误');
      return `${service}开放平台拒绝了接入请求（${detail}）。请先核对应用状态、应用区域（飞书 / Lark 国际版）及开发者后台配置后重试。`;
    }
    case 'network': {
      switch (info.networkSubtype) {
        case 'timeout': {
          const timeoutPart = info.budgetMs ? `（>${info.budgetMs}ms）` : '';
          const statusPart = info.httpStatus === 408 ? `（HTTP ${info.httpStatus}）` : '';
          return `连接${service}开放平台请求超时${timeoutPart}${statusPart}，并非凭据错误。请检查本机网络、防火墙或代理配置后重试。`;
        }
        case 'proxy': {
          const statusPart = info.httpStatus === 407 ? '（HTTP 407 需要代理认证）' : '（代理连接失败）';
          return `无法经代理连接${service}开放平台${statusPart}，并非凭据错误。请检查本机 HTTP/HTTPS 代理配置或认证设置后重试。`;
        }
        case 'tls':
          return `连接${service}开放平台时 TLS 证书校验失败，并非凭据错误。请检查系统时间、企业根证书或代理 TLS 拦截设置后重试。`;
        case 'dns': {
          const codePart = info.posixCode ? `（${info.posixCode}）` : '';
          return `无法解析${service}开放平台域名${codePart}，并非凭据错误。请检查 DNS、网络连接或应用区域（飞书 / Lark 国际版）后重试。`;
        }
        case 'gateway': {
          const statusPart = info.httpStatus !== undefined ? `（HTTP ${info.httpStatus}）` : '';
          return `${service}开放平台或上游网关暂时不可用${statusPart}，并非凭据错误。请检查代理或网络状态并稍后重试。`;
        }
        default: {
          const codePart = info.posixCode ? `（${info.posixCode}）` : '';
          return `无法连接到${service}开放平台${codePart}，并非凭据错误。请检查本机网络、防火墙或代理配置后重试。`;
        }
      }
    }
    default: {
      if (info.nonJsonResponse) {
        const statusPart = info.httpStatus !== undefined ? `（HTTP ${info.httpStatus}，非 JSON）` : '（响应非 JSON）';
        return `${service}开放平台返回了非预期响应${statusPart}。请检查代理、企业网关拦截或自定义 OpenAPI 地址后重试。`;
      }
      return `无法完成${service}接入验证。请检查应用状态、网络连接及开发者后台配置后重试。`;
    }
  }
}

export function classifyLarkApiFailureBody(
  body: unknown,
  opts: {
    brand?: LarkSetupBrand;
    httpStatus?: number;
    secrets?: readonly (string | undefined)[];
    clientAssertion?: boolean;
    locale?: LarkSetupLocale;
  } = {},
): LarkSetupFailureInfo & { message: string } {
  const rec = body && typeof body === 'object' ? body as Record<string, unknown> : undefined;
  const rawCode = rec?.code;
  const apiCode = typeof rawCode === 'number' && Number.isFinite(rawCode) ? rawCode : undefined;
  const rawMsgCandidate = rec?.msg ?? rec?.error_description ?? rec?.error;
  const cleanMsg = typeof rawMsgCandidate === 'string'
    ? sanitizeLarkSetupText(rawMsgCandidate, opts.secrets)
    : '';
  const httpStatus = typeof opts.httpStatus === 'number' && Number.isFinite(opts.httpStatus)
    ? opts.httpStatus
    : undefined;
  const locale = opts.locale ?? 'zh';
  const brand = opts.brand;

  const isClientAssertionAuthFailure = Boolean(opts.clientAssertion) && (
    apiCode === 401
    || apiCode === 403
    || httpStatus === 401
    || httpStatus === 403
    || rec?.error === 'invalid_client'
    || rec?.error === 'unauthorized_client'
  );

  let info: LarkSetupFailureInfo;
  if (httpStatus === 408) {
    info = {
      kind: 'network',
      brand,
      networkSubtype: 'timeout',
      httpStatus: 408,
      detail: 'HTTP 408',
    };
  } else if (
    (apiCode !== undefined && INVALID_CREDENTIAL_API_CODES.has(apiCode))
    || isClientAssertionAuthFailure
  ) {
    const codePart = apiCode !== undefined ? `code=${apiCode}` : (httpStatus !== undefined ? `HTTP ${httpStatus}` : '');
    const detail = cleanMsg && codePart
      ? `${cleanMsg} (${codePart})`
      : (cleanMsg || codePart || undefined);
    info = {
      kind: 'invalid_credentials',
      brand,
      ...(apiCode !== undefined ? { apiCode } : {}),
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...(detail ? { detail } : {}),
    };
  } else if (apiCode !== undefined && BOT_FEATURE_DISABLED_API_CODES.has(apiCode)) {
    info = {
      kind: 'bot_feature_disabled',
      brand,
      apiCode,
      detail: cleanMsg ? `${cleanMsg} (code=${apiCode})` : `code=${apiCode}`,
    };
  } else if (apiCode === LARK_CODE_PLATFORM_POLICY_DENIED) {
    info = {
      kind: 'platform_policy',
      brand,
      apiCode,
      detail: cleanMsg ? `${cleanMsg} (code=${apiCode})` : `code=${apiCode}`,
    };
  } else if (apiCode !== undefined && apiCode !== 0) {
    info = {
      kind: 'api_refused',
      brand,
      apiCode,
      detail: cleanMsg ? `${cleanMsg} (code=${apiCode})` : `code=${apiCode}`,
    };
  } else if (isGatewayOrProxyHttpStatus(httpStatus)) {
    const networkSubtype: LarkNetworkFailureSubtype = httpStatus === 407 ? 'proxy' : 'gateway';
    info = {
      kind: 'network',
      brand,
      networkSubtype,
      httpStatus,
      detail: `HTTP ${httpStatus}`,
    };
  } else {
    info = {
      kind: 'unknown',
      brand,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...(httpStatus !== undefined ? { detail: `HTTP ${httpStatus}` } : {}),
    };
  }

  return {
    ...info,
    message: formatLarkSetupFailureFeedback(info, locale),
  };
}

export function isDeterministicBotCapabilityFailure(kind: string | undefined): boolean {
  return kind === 'bot_feature_disabled' || kind === 'platform_policy';
}

export function manualOnboardingErrorCodeForKind(kind: string | undefined): ManualLarkSetupErrorCode {
  switch (kind) {
    case 'invalid_credentials':
      return MANUAL_LARK_SETUP_ERRORS.invalidCredentials;
    case 'bot_feature_disabled':
      return MANUAL_LARK_SETUP_ERRORS.botFeatureDisabled;
    case 'platform_policy':
      return MANUAL_LARK_SETUP_ERRORS.platformPolicy;
    case 'api_refused':
      return MANUAL_LARK_SETUP_ERRORS.apiRefused;
    case 'network':
      return MANUAL_LARK_SETUP_ERRORS.network;
    default:
      return MANUAL_LARK_SETUP_ERRORS.unknown;
  }
}
