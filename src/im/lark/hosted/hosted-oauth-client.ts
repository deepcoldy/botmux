import { randomUUID } from 'node:crypto';
import { logger } from '../../../utils/logger.js';
import {
  createHostedFileCredentialProvider,
  assertHostedCredentialFileReady,
  resolveHostedRequestIdentity,
  type HostedCredentialProvider,
  type HostedGenerationProvider,
} from './hosted-credential.js';
import { normalizeHostedPlatformUrl, hostedLoopbackHttpAllowed, type LarkTransportConfig } from './transport-config.js';
import {
  hostedOAuthUnavailableError,
  setHostedOAuthTransport,
  syncHostedOAuthApp,
  __testOnly_resetHostedOAuthTransports,
  type HostedOAuthDevicePayload,
  type HostedOAuthH5Payload,
  type HostedOAuthResult,
  type HostedOAuthTokenPayload,
  type HostedOAuthTransport,
} from '../../../utils/hosted-oauth-transport.js';

export interface CreateHostedOAuthClientOptions {
  appId: string;
  platformUrl: string;
  credentialRef?: string;
  hostedBotId?: string;
  credentialProvider?: HostedCredentialProvider;
  generationProvider?: HostedGenerationProvider;
  allowLoopbackHttp?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

type OAuthOperation = 'exchange' | 'refresh' | 'device-begin' | 'device-poll' | 'h5-exchange';

const DEFAULT_TIMEOUT_MS = 15_000;

function requestSignal(input: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return input ? AbortSignal.any([input, timeout]) : timeout;
}

/** Platform-owned user OAuth. No method accepts or persists a Lark app secret. */
export function createHostedOAuthTransport(options: CreateHostedOAuthClientOptions): HostedOAuthTransport {
  const platformUrl = normalizeHostedPlatformUrl(options.platformUrl, {
    allowLoopbackHttp: options.allowLoopbackHttp,
  });
  const credentialProvider = options.credentialProvider
    ?? (options.credentialRef ? createHostedFileCredentialProvider(options.credentialRef) : undefined);
  if (!credentialProvider) throw new Error('Hosted credentialRef or in-memory credentialProvider is required');
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const post = async <T>(
    operation: OAuthOperation,
    appId: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<HostedOAuthResult<T>> => {
    if (appId !== options.appId) throw hostedOAuthUnavailableError();
    let identity;
    try {
      identity = await resolveHostedRequestIdentity({
        credentialProvider,
        generationProvider: options.generationProvider,
        hostedBotId: options.hostedBotId,
      });
    } catch {
      // Provider errors can contain local paths or arbitrary provider text. Keep
      // the hosted boundary deterministic and never fall back to a direct secret.
      throw hostedOAuthUnavailableError();
    }
    const url = new URL(
      `/v1/machine/hosted-bots/${encodeURIComponent(options.appId)}/lark-oauth/${operation}`,
      platformUrl,
    );
    let response: Response;
    const effectiveSignal = requestSignal(signal, timeoutMs);
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${identity.credential.hbt}`,
          'x-botmux-hosted-bot-id': identity.hostedBotId,
          'x-botmux-hosted-generation': String(identity.generation.generation),
          'x-botmux-hosted-incarnation': String(identity.generation.incarnation),
          'x-botmux-request-id': randomUUID(),
        },
        body: JSON.stringify(body),
        cache: 'no-store',
        redirect: 'error',
        signal: effectiveSignal,
      });
    } catch (error) {
      if (effectiveSignal.aborted) throw error;
      throw new Error(`托管 OAuth 代理请求失败（${operation}）`);
    }
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new Error(`托管 OAuth 代理返回了无效 JSON（HTTP ${response.status}）`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`托管 OAuth 代理返回了无效响应（HTTP ${response.status}）`);
    }
    const payload = { ...parsed } as Record<string, unknown>;
    // Feishu compatibility: an omitted access-token lifetime means 7000 seconds.
    if (response.ok && (operation === 'exchange' || operation === 'refresh' || operation === 'device-poll')
      && payload.expires_in === undefined) {
      payload.expires_in = 7000;
    }
    return { ok: response.ok, status: response.status, body: payload as T };
  };

  return {
    exchangeCode: input => post<HostedOAuthTokenPayload>('exchange', input.appId, {
      code: input.code,
      redirectUri: input.redirectUri,
      ...(input.codeVerifier !== undefined ? { codeVerifier: input.codeVerifier } : {}),
    }, input.signal),
    refresh: input => post<HostedOAuthTokenPayload>('refresh', input.appId, {
      refreshToken: input.refreshToken,
    }, input.signal),
    beginDevice: input => post<HostedOAuthDevicePayload>('device-begin', input.appId, {
      scopes: [...input.scopes],
    }, input.signal),
    pollDevice: input => post<HostedOAuthTokenPayload>('device-poll', input.appId, {
      deviceCode: input.deviceCode,
    }, input.signal),
    exchangeH5Code: input => post<HostedOAuthH5Payload>('h5-exchange', input.appId, {
      code: input.code,
    }, input.signal),
  };
}

export interface HostedOAuthConfig {
  larkAppId: string;
  larkTransport?: LarkTransportConfig;
}

const configManagedApps = new Set<string>();

export function __testOnly_resetHostedOAuthClient(): void {
  configManagedApps.clear();
  __testOnly_resetHostedOAuthTransports();
}

export function retainHostedOAuthAppUnavailable(appId: string): void {
  configManagedApps.add(appId);
  syncHostedOAuthApp(appId, true);
  setHostedOAuthTransport(appId, null);
}

/** A configuration read failure must not leave an older hosted authority able
 * to complete a callback. Keep the hosted marker, but make its transport null. */
export function invalidateHostedOAuthTransportConfigs(): void {
  for (const appId of configManagedApps) setHostedOAuthTransport(appId, null);
}

/** Reconcile one process-local app. A damaged/missing credential leaves an
 * intentional null marker, so a residual AppSecret can never select direct OAuth. */
export function syncHostedOAuthTransport(config: HostedOAuthConfig): HostedOAuthTransport | null {
  const appId = config.larkAppId;
  const transport = config.larkTransport;
  if (transport?.mode !== 'hosted') {
    configManagedApps.delete(appId);
    syncHostedOAuthApp(appId, false);
    return null;
  }
  // Single-config issuance and batch reconciliation share ownership. Otherwise
  // an app removed after /feed-groups/auth-url would keep its old authority.
  configManagedApps.add(appId);
  syncHostedOAuthApp(appId, true);
  try {
    if (transport.credentialRef) assertHostedCredentialFileReady(transport.credentialRef);
    const client = createHostedOAuthTransport({
      appId,
      platformUrl: transport.platformUrl,
      credentialRef: transport.credentialRef,
      hostedBotId: transport.hostedBotId,
      allowLoopbackHttp: hostedLoopbackHttpAllowed(),
    });
    setHostedOAuthTransport(appId, client);
    return client;
  } catch (error) {
    warnHostedOAuthSyncFailed(appId, error);
    setHostedOAuthTransport(appId, null);
    return null;
  }
}

/**
 * Map a transport-sync failure to a safe machine-readable reason. Raw error
 * text is never logged: credential/provider errors can embed local paths or
 * provider text, and URL errors can carry configuration detail. The reason is
 * enough to distinguish a missing credentialRef, an unreadable/non-0600 or
 * malformed credential file, and an invalid platform URL.
 */
export function classifyHostedOAuthSyncError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('credentialRef or in-memory credentialProvider is required')) {
    return 'credential_ref_missing';
  }
  if (message.includes('hosted credential file is missing, unreadable, not a regular 0600 file')) {
    return 'credential_file_not_ready';
  }
  if (message.includes('loopback HTTP only')) {
    return 'platform_url_loopback_forbidden';
  }
  if (message.includes('OpenAPI base URL') || message.includes('Invalid URL') || message.includes('platformUrl')) {
    return 'platform_url_invalid';
  }
  return 'transport_init_failed';
}

/** Log the sync failure with only appId + classification; never credential material. */
function warnHostedOAuthSyncFailed(appId: string, error: unknown): void {
  logger.warn(`[hosted-oauth] transport sync unavailable app=${appId} reason=${classifyHostedOAuthSyncError(error)}`);
}

export function assertHostedOAuthConfigsUnique(configs: readonly HostedOAuthConfig[]): void {
  const seen = new Set<string>();
  for (const config of configs) {
    if (seen.has(config.larkAppId)) throw new Error('Duplicate hosted OAuth app id in bot configuration');
    seen.add(config.larkAppId);
  }
}

/** Reconcile Dashboard's independently loaded bots.json snapshot. An explicit
 * hosted→direct transition clears the marker in syncHostedOAuthTransport. A
 * removed bot instead retains ownership with a null transport: its former
 * hosted authority must not turn a residual AppSecret into direct OAuth. */
export function syncHostedOAuthTransports(configs: readonly HostedOAuthConfig[]): void {
  // Reject ambiguous authority before changing any process-local registration.
  assertHostedOAuthConfigsUnique(configs);
  const next = new Set<string>();
  for (const config of configs) {
    if (config.larkTransport?.mode === 'hosted') next.add(config.larkAppId);
    syncHostedOAuthTransport(config);
  }
  for (const appId of [...configManagedApps]) {
    if (next.has(appId)) continue;
    // Direct configs have already cleared both ownership and marker above.
    // Anything still owned here disappeared from the config batch entirely.
    retainHostedOAuthAppUnavailable(appId);
  }
}
