import { readPlatformBinding, readPlatformBindingByUrl } from './binding.js';
import { withHardTimeout } from './credential-grant-client.js';
import { getJson } from './platform-http.js';

export const LARK_CAPABILITIES_PATH = '/v1/machine/lark-capabilities';
const UNION_ID_RE = /^on_[A-Za-z0-9_-]{1,125}$/;
const ERROR_CODE_RE = /^[a-z][a-z0-9_:-]{0,127}$/;
const LARK_USER_SCOPE_ERRORS = new Set([
  'scope_unavailable',
  'scope_unknown',
  'not_authorized',
  'credential_reauth_required',
]);

export type LarkCapabilitiesFailureReason =
  | 'unbound'
  | 'missing_machine_token'
  | 'invalid_union_id'
  | 'binding_unavailable'
  | 'not_deployed'
  | 'invalid_machine_token'
  | 'not_teammate'
  | 'forbidden'
  | 'store_unavailable'
  | 'credential_vault_disabled'
  | 'invalid'
  | 'timeout'
  | 'network'
  | 'invalid_response'
  | 'lark_user_scopes_unknown'
  | 'http_error';

export interface LarkCapabilitiesProbe {
  bound: boolean;
  endpointDeployed: boolean;
  sendAsUserSupported: boolean;
  larkUserScopesStatus: string;
  larkUserScopesError?: string;
  userAuthorizedSendAsUser: boolean;
  readGroupAsUserSupported: boolean;
  readP2pAsUserSupported: boolean;
  platformCredentialsUrl?: string;
  reason?: LarkCapabilitiesFailureReason;
  status?: number;
}

export interface LarkCapabilitiesClientOptions {
  binding?: { platformUrl: string; machineToken: string; machineId?: string } | null;
  /** Select the same machine binding as the subsequent hosted grant. */
  platformUrl?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  http?: { get: typeof getJson };
}

export function ownerSendReady(probe: LarkCapabilitiesProbe): boolean {
  return probe.bound === true && probe.endpointDeployed === true && !probe.reason
    && probe.larkUserScopesStatus === 'known' && !probe.larkUserScopesError
    && probe.sendAsUserSupported === true && probe.userAuthorizedSendAsUser === true;
}

function unavailable(
  base: Pick<LarkCapabilitiesProbe, 'bound' | 'endpointDeployed'>,
  reason: LarkCapabilitiesFailureReason,
  status?: number,
): LarkCapabilitiesProbe {
  return {
    ...base,
    sendAsUserSupported: false,
    larkUserScopesStatus: 'unknown',
    userAuthorizedSendAsUser: false,
    readGroupAsUserSupported: false,
    readP2pAsUserSupported: false,
    reason,
    ...(status !== undefined ? { status } : {}),
  };
}

function safeErrorCode(raw: unknown): string | undefined {
  return typeof raw === 'string' && ERROR_CODE_RE.test(raw) ? raw : undefined;
}

function safeScopeError(raw: unknown): string | undefined {
  return typeof raw === 'string' && LARK_USER_SCOPE_ERRORS.has(raw) ? raw : undefined;
}

function sameOriginHttpsUrl(platformUrl: string, raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  try {
    const candidate = new URL(raw);
    const platform = new URL(platformUrl);
    return candidate.protocol === 'https:' && candidate.origin === platform.origin
      ? candidate.toString()
      : undefined;
  } catch {
    return undefined;
  }
}

function platformCredentialsUrl(
  platformUrl: string,
  raw: unknown,
  sendAsUserSupported: boolean,
): string | undefined {
  const explicit = sameOriginHttpsUrl(platformUrl, raw);
  if (explicit || raw !== undefined || !sendAsUserSupported) return explicit;
  // Older platform deployments omit the generic credentials link on unscoped
  // probes. Derive only the fixed same-origin HTTPS route, never an upstream URL.
  try {
    const origin = new URL(platformUrl).origin;
    return sameOriginHttpsUrl(platformUrl, `${origin}/credentials?scope=im%3Amessage.send_as_user`);
  } catch {
    return undefined;
  }
}

function statusReason(status: number, json: unknown): LarkCapabilitiesFailureReason {
  const code = safeErrorCode((json as { error?: unknown } | null)?.error);
  if (status === 404) return 'not_deployed';
  if (status === 401) return 'invalid_machine_token';
  if (status === 403 && code === 'not_teammate') return 'not_teammate';
  if (status === 403) return 'forbidden';
  if (status === 503 && code === 'store_unavailable') return 'store_unavailable';
  if (status === 503 && code === 'credential_vault_disabled') return 'credential_vault_disabled';
  if (status === 400) return 'invalid';
  return 'http_error';
}

/** Read-only, machine-auth capability probe. Every failure is a negative
 * capability verdict; upstream bodies and transport messages are never echoed. */
export async function probeLarkCapabilities(
  request: { unionId?: string } = {},
  options: LarkCapabilitiesClientOptions = {},
): Promise<LarkCapabilitiesProbe> {
  let stored: LarkCapabilitiesClientOptions['binding'];
  try {
    stored = options.binding !== undefined ? options.binding
      : options.platformUrl === undefined ? readPlatformBinding() : readPlatformBindingByUrl(options.platformUrl);
  } catch {
    return unavailable({ bound: true, endpointDeployed: false }, 'binding_unavailable');
  }
  if (!stored) return unavailable({ bound: false, endpointDeployed: false }, 'unbound');
  if (!stored.machineToken) return unavailable({ bound: true, endpointDeployed: false }, 'missing_machine_token');
  if (request.unionId !== undefined && !UNION_ID_RE.test(request.unionId)) {
    return unavailable({ bound: true, endpointDeployed: false }, 'invalid_union_id');
  }
  const base = { bound: true, endpointDeployed: false };
  let url: string;
  try {
    url = `${stored.platformUrl.replace(/\/+$/, '')}${LARK_CAPABILITIES_PATH}`;
    // Validate the origin before sending a machine credential to it.
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('invalid protocol');
  } catch {
    return unavailable(base, 'network');
  }
  if (request.unionId && UNION_ID_RE.test(request.unionId)) {
    url += `?unionId=${encodeURIComponent(request.unionId)}`;
  }
  const timeoutMs = options.timeoutMs ?? 5_000;
  let response: { status: number; json: unknown };
  try {
    const http = options.http ?? { get: getJson };
    response = await withHardTimeout(
      signal => http.get(url, {
        headers: { authorization: `Bearer ${stored.machineToken}` },
        timeoutMs,
        freshConnection: true,
        signal,
      }),
      timeoutMs,
      options.signal,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return unavailable(base, /timeout|timed out|超时/iu.test(message) ? 'timeout' : 'network');
  }

  if (response.status < 200 || response.status >= 300) {
    const failure = unavailable(base, statusReason(response.status, response.json), response.status);
    // A routed 401/403/503 proves the endpoint exists even though it cannot
    // provide a positive capability answer.
    return { ...failure, endpointDeployed: response.status !== 404 };
  }
  const raw = response.json;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return unavailable({ bound: true, endpointDeployed: true }, 'invalid_response', response.status);
  }
  const rec = raw as Record<string, unknown>;
  const personScoped = request.unionId !== undefined;
  if (typeof rec.larkUserScopesStatus !== 'string'
      || typeof rec.sendAsUserSupported !== 'boolean'
      || (personScoped
        ? typeof rec.userAuthorizedSendAsUser !== 'boolean'
        : rec.userAuthorizedSendAsUser !== undefined && typeof rec.userAuthorizedSendAsUser !== 'boolean')) {
    return unavailable({ bound: true, endpointDeployed: true }, 'invalid_response', response.status);
  }
  if (rec.larkUserScopesStatus !== 'known') {
    return {
      ...unavailable({ bound: true, endpointDeployed: true }, 'lark_user_scopes_unknown', response.status),
      larkUserScopesStatus: 'unknown',
      ...(safeScopeError(rec.larkUserScopesError) ? { larkUserScopesError: safeScopeError(rec.larkUserScopesError) } : {}),
    };
  }
  if (personScoped && rec.userAuthorizedSendAsUser === true && rec.larkUserScopesError) {
    return unavailable({ bound: true, endpointDeployed: true }, 'invalid_response', response.status);
  }
  const credentialsUrl = platformCredentialsUrl(stored.platformUrl, rec.platformCredentialsUrl, rec.sendAsUserSupported);
  return {
    bound: true,
    endpointDeployed: true,
    sendAsUserSupported: rec.sendAsUserSupported,
    larkUserScopesStatus: 'known',
    ...(safeScopeError(rec.larkUserScopesError) ? { larkUserScopesError: safeScopeError(rec.larkUserScopesError) } : {}),
    // An unscoped response can describe application capability only. Even if an
    // upstream build includes a user bit, it is not evidence for any owner.
    userAuthorizedSendAsUser: personScoped ? rec.userAuthorizedSendAsUser as boolean : false,
    readGroupAsUserSupported: rec.readGroupAsUserSupported === true,
    readP2pAsUserSupported: rec.readP2pAsUserSupported === true,
    ...(credentialsUrl ? { platformCredentialsUrl: credentialsUrl } : {}),
    status: response.status,
  };
}
