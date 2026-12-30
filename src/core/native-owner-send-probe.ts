/**
 * Strictly read-only, side-effect-free native `im:message.send_as_user`
 * capability probe for a single Bot (app × tenant/brand × owner person).
 *
 * Design invariants:
 * - Zero write side effects: NEVER sends a message, NEVER creates a chat,
 *   NEVER applies for app scopes, and NEVER initiates OAuth automatically.
 * - Independent dimensions: separates (1) local switch state, (2) app-level
 *   scope support on Feishu OpenAPI, (3) owner-level live OAuth grant, and
 *   (4) optional central-platform channel compatibility.
 * - Honest unknowns: a token file merely existing or missing scope metadata
 *   NEVER yields `authorized`; missing `application:application:self_manage`
 *   explicitly yields `appSupport: 'unknown'` rather than guessing.
 * - Race & account-switch safety: {@link NativeOwnerSendProbeCoordinator} keys
 *   caching and in-flight deduplication by `(appId, ownerKey, authEpoch,
 *   transportFingerprint)` with monotonic epoch invalidation so stale replies
 *   can never pollute a newly switched Bot or owner.
 * - Zero secret leakage: no access token, refresh token, appSecret, machine
 *   token, or raw upstream response body ever leaves this module.
 */
import type { BotConfig } from '../bot-registry.js';
import type { GlobalConfig } from '../global-config.js';
import { createLarkRequestExecutor, larkRequestIdentityFromBot } from '../im/lark/hosted/request-executor.js';
import { larkHosts, normalizeBrand, type Brand } from '../im/lark/lark-runtime-hosts.js';
import { readPlatformBinding, readPlatformBindingByUrl, type PlatformBinding } from '../platform/binding.js';
import { withHardTimeout } from '../platform/credential-grant-client.js';
import { ownerSendReady, probeLarkCapabilities, type LarkCapabilitiesProbe } from '../platform/lark-capabilities-client.js';
import { getJson } from '../platform/platform-http.js';
import { lookupAppVersionReview, reviewHoldsScopes, type AppVersionReviewLookup } from '../utils/lark-app-version.js';
import { SEND_AS_USER_OAUTH_SCOPES } from '../utils/lark-scope-catalog.js';
import { larkScopeSatisfies } from '../utils/lark-scope-match.js';
import { isUsableOpenId } from '../utils/open-id.js';
import {
  getUserTokenEpoch,
  inspectUserTokenMetadata,
  resolveUserTokenWithScopes,
  type UserTokenMetadataSnapshot,
} from '../utils/user-token.js';
import {
  buildSelfManageScopeConsoleDeepLink,
  buildSendAsUserScopeConsoleDeepLink,
  describeLegacyNativeOwnerSendCompat,
  NATIVE_OWNER_SEND_SCOPE,
  resolveNativeOwnerSendSwitchState,
  type NativeOwnerSendLegacyCompat,
  type NativeOwnerSendSwitchState,
} from './native-owner-send-policy.js';

export type NativeOwnerSendProbeBot = Pick<
  BotConfig,
  | 'larkAppId'
  | 'larkAppSecret'
  | 'brand'
  | 'openApiBaseUrl'
  | 'clientAssertion'
  | 'larkTransport'
  | 'apiOnly'
  | 'nativeOwnerSendEnabled'
  | 'steward'
  | 'allowedUsers'
  | 'ownerOpenId'
  | 'ownerUnionId'
>;

export type NativeOwnerIdentityState = 'resolved' | 'unresolved' | 'ambiguous';

export interface NativeOwnerProbeIdentity {
  state: NativeOwnerIdentityState;
  openId?: string;
  unionId?: string;
  name?: string;
}

export type NativeAppSupportState =
  | 'supported'
  | 'unsupported'
  | 'pending_review'
  | 'unknown'
  | 'probe_failed';

export type NativeUserAuthState =
  | 'authorized'
  | 'missing_scope'
  | 'not_authorized'
  | 'expired'
  | 'revoked'
  | 'identity_mismatch'
  | 'owner_unresolved'
  | 'owner_ambiguous'
  | 'unknown'
  | 'probe_failed';

export type NativePlatformChannelState =
  | 'unbound'
  | 'ready'
  | 'needs_authorization'
  | 'unsupported'
  | 'owner_union_missing'
  | 'unknown'
  | 'probe_failed';

export type NativeOwnerSendOverallState =
  | 'ready'
  | 'disabled_by_switch'
  | 'switch_not_enabled'
  | 'needs_authorization'
  | 'app_unsupported'
  | 'app_pending_review'
  | 'app_support_unknown'
  | 'owner_unresolved'
  | 'unknown'
  | 'probe_failed';

export interface NativeOwnerSendAppSupportSnapshot {
  state: NativeAppSupportState;
  reason?: string;
  reviewVersion?: string;
  scopeConsoleUrl: string;
  selfManageConsoleUrl?: string;
}

export interface NativeOwnerSendUserAuthSnapshot {
  state: NativeUserAuthState;
  reason?: string;
  liveVerified: boolean;
  hasScopeMetadata: boolean;
  explicitlyRequestedOnDemand: boolean;
  expiresAt?: string;
  refreshExpiresAt?: string;
  authorizedUserName?: string;
  tenantKey?: string;
}

export interface NativeOwnerSendPlatformChannelSnapshot {
  bound: boolean;
  state: NativePlatformChannelState;
  sendAsUserSupported: boolean;
  userAuthorizedSendAsUser: boolean;
  reason?: string;
  authorizeUrl?: string;
}

export interface NativeOwnerSendProbeSnapshot {
  appId: string;
  brand: Brand;
  transportMode: 'direct' | 'hosted';
  probedAt: number;
  requiredScope: string;
  switchState: NativeOwnerSendSwitchState;
  nativeOwnerSendEnabled: boolean | null;
  legacyCompat: NativeOwnerSendLegacyCompat;
  owner: NativeOwnerProbeIdentity;
  appSupport: NativeOwnerSendAppSupportSnapshot;
  userAuth: NativeOwnerSendUserAuthSnapshot;
  platformChannel: NativeOwnerSendPlatformChannelSnapshot;
  overall: NativeOwnerSendOverallState;
  /** Exact channel available right now for new native sends (null if not sendable or switch not enabled). */
  activeChannel: 'private-bot' | 'platform' | null;
  /** True only when switch is enabled AND at least one verified native channel can send right now. */
  canSend: boolean;
  /** True when private-bot user auth passed live verification and app is not proven unsupported. */
  directReady: boolean;
  /** True when platform channel is bound, supports send_as_user, and owner is authorized on platform. */
  platformReady: boolean;
}

export interface NativeOwnerSendProbeDeps {
  fetchApplicationInfo?: (
    bot: NativeOwnerSendProbeBot,
    signal: AbortSignal,
  ) => Promise<{ ok: true; payload: unknown } | { ok: false; kind: 'invalid_credentials' | 'network' | 'timeout' | 'http_error'; status?: number }>;
  fetchApplicationScopes?: (
    bot: NativeOwnerSendProbeBot,
    signal: AbortSignal,
  ) => Promise<{ ok: true; payload: unknown } | { ok: false }>;
  lookupAppVersionReview?: (
    appId: string,
    appSecret: string,
    brand: Brand,
    opts: {
      signal?: AbortSignal;
      budgetMs?: number;
      openApiBaseUrl?: string;
      clientAssertion?: BotConfig['clientAssertion'];
      larkTransport?: BotConfig['larkTransport'];
    },
  ) => Promise<AppVersionReviewLookup>;
  inspectTokenMetadata?: (
    appId: string,
    brand: Brand,
    openId: string | undefined,
    requiredScopes: readonly string[],
  ) => UserTokenMetadataSnapshot | null;
  resolveToken?: typeof resolveUserTokenWithScopes;
  fetchUserInfo?: (
    origin: string,
    accessToken: string,
    signal: AbortSignal,
    timeoutMs: number,
  ) => Promise<{ status: number; json: unknown }>;
  readBinding?: (platformUrl?: string) => Pick<PlatformBinding, 'platformUrl' | 'machineToken' | 'machineId'> | null;
  probePlatform?: typeof probeLarkCapabilities;
  readGlobalConfig?: () => Pick<GlobalConfig, 'personalSubstitute'> | undefined;
  readUserTokenEpoch?: (appId: string, openId?: string) => number;
  now?: () => number;
  timeoutMs?: number;
}

const DEFAULT_PROBE_TIMEOUT_MS = 6_000;
const REVOKED_USER_TOKEN_CODES = new Set([
  20005, 20026, 20027, 99991668, 99991669, 99991671, 99991677, 99991679,
]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

async function defaultFetchApplicationInfo(
  bot: NativeOwnerSendProbeBot,
  signal: AbortSignal,
): Promise<{ ok: true; payload: unknown } | { ok: false; kind: 'invalid_credentials' | 'network' | 'timeout' | 'http_error'; status?: number }> {
  const executor = createLarkRequestExecutor(larkRequestIdentityFromBot(bot), { inheritRegisteredTransport: true });
  try {
    const prepared = await executor.prepare({ signal });
    if (!prepared.ok) {
      return { ok: false, kind: 'invalid_credentials' };
    }
    const payload = await executor.requestJson({
      path: `/open-apis/application/v6/applications/${encodeURIComponent(bot.larkAppId)}`,
      params: { lang: 'zh_cn' },
      signal,
    });
    return { ok: true, payload };
  } catch (error) {
    if (signal.aborted || (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'))) {
      return { ok: false, kind: 'timeout' };
    }
    const status = typeof (error as { response?: { status?: unknown } } | null)?.response?.status === 'number'
      ? (error as { response: { status: number } }).response.status
      : undefined;
    if (status === 401 || status === 403) return { ok: false, kind: 'invalid_credentials', status };
    if (status !== undefined) return { ok: false, kind: 'http_error', status };
    return { ok: false, kind: 'network' };
  }
}

async function defaultFetchApplicationScopes(
  bot: NativeOwnerSendProbeBot,
  signal: AbortSignal,
): Promise<{ ok: true; payload: unknown } | { ok: false }> {
  const executor = createLarkRequestExecutor(larkRequestIdentityFromBot(bot), { inheritRegisteredTransport: true });
  try {
    const prepared = await executor.prepare({ signal });
    if (!prepared.ok) return { ok: false };
    const payload = await executor.requestJson({
      path: '/open-apis/application/v6/scopes',
      signal,
    });
    return { ok: true, payload };
  } catch {
    return { ok: false };
  }
}

async function defaultFetchUserInfo(
  origin: string,
  accessToken: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<{ status: number; json: unknown }> {
  return withHardTimeout(
    innerSignal => getJson(`${origin}/open-apis/authen/v1/user_info`, {
      headers: { authorization: `Bearer ${accessToken}` },
      timeoutMs,
      freshConnection: true,
      maxResponseBytes: 64 * 1024,
      signal: innerSignal,
    }),
    timeoutMs,
    signal,
  );
}

function defaultReadBinding(platformUrl?: string): Pick<PlatformBinding, 'platformUrl' | 'machineToken' | 'machineId'> | null {
  try {
    return platformUrl === undefined ? readPlatformBinding() : readPlatformBindingByUrl(platformUrl);
  } catch {
    return null;
  }
}

async function probeAppSupport(
  bot: NativeOwnerSendProbeBot,
  brand: Brand,
  deps: NativeOwnerSendProbeDeps,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<NativeOwnerSendAppSupportSnapshot> {
  const scopeConsoleUrl = buildSendAsUserScopeConsoleDeepLink(bot.larkAppId, brand, bot.openApiBaseUrl);
  const selfManageConsoleUrl = buildSelfManageScopeConsoleDeepLink(bot.larkAppId, brand, bot.openApiBaseUrl);
  const infoRes = await (deps.fetchApplicationInfo ?? defaultFetchApplicationInfo)(bot, signal);
  if (!infoRes.ok) {
    return {
      state: 'probe_failed',
      reason: infoRes.kind,
      scopeConsoleUrl,
    };
  }
  const body = asRecord(infoRes.payload);
  if (!body) {
    return { state: 'probe_failed', reason: 'invalid_response', scopeConsoleUrl };
  }
  if (body.code === 99991672) {
    const scopesFallback = await (deps.fetchApplicationScopes ?? defaultFetchApplicationScopes)(bot, signal);
    if (scopesFallback.ok) {
      const fbBody = asRecord(scopesFallback.payload);
      const fbScopes = fbBody?.code === 0 ? asRecord(fbBody.data)?.scopes : undefined;
      if (Array.isArray(fbScopes)) {
        const hit = fbScopes.some(rawItem => {
          const item = asRecord(rawItem);
          const name = nonEmptyString(item?.scope_name);
          const scopeType = nonEmptyString(item?.scope_type);
          const grantStatus = item?.grant_status;
          return !!name
            && larkScopeSatisfies(NATIVE_OWNER_SEND_SCOPE, name)
            && scopeType === 'user'
            && (grantStatus === 1 || grantStatus === 2);
        });
        if (hit) return { state: 'supported', scopeConsoleUrl };
      }
    }
    return {
      state: 'unknown',
      reason: 'missing_self_manage',
      scopeConsoleUrl,
      selfManageConsoleUrl,
    };
  }
  if (body.code !== 0) {
    return {
      state: 'probe_failed',
      reason: typeof body.code === 'number' ? `lark_code_${body.code}` : 'lark_error',
      scopeConsoleUrl,
    };
  }
  const data = asRecord(body.data);
  const appRec = asRecord(data?.app) ?? asRecord(data?.application);
  const scopesRaw = appRec?.scopes ?? data?.scopes;
  if (!Array.isArray(scopesRaw) || scopesRaw.length === 0) {
    const review = await (deps.lookupAppVersionReview ?? lookupAppVersionReview)(
      bot.larkAppId,
      bot.larkAppSecret,
      brand,
      {
        signal,
        budgetMs: Math.min(timeoutMs, 4_000),
        openApiBaseUrl: bot.openApiBaseUrl,
        clientAssertion: bot.clientAssertion,
        larkTransport: bot.larkTransport,
      },
    ).catch(() => ({ state: 'unknown' as const, reason: 'review_lookup_failed' }));
    if (reviewHoldsScopes(review, SEND_AS_USER_OAUTH_SCOPES)) {
      return {
        state: 'pending_review',
        reason: 'scope_in_review',
        ...(review.version ? { reviewVersion: review.version } : {}),
        scopeConsoleUrl,
      };
    }
    return {
      state: 'unknown',
      reason: 'empty_app_scopes',
      scopeConsoleUrl,
      selfManageConsoleUrl,
    };
  }

  let matched = false;
  let confirmedUserBucket = false;
  let explicitlyNonUserBucket = false;
  for (const rawEntry of scopesRaw) {
    const entryName = typeof rawEntry === 'string'
      ? rawEntry.trim()
      : nonEmptyString(asRecord(rawEntry)?.scope);
    if (!entryName || !larkScopeSatisfies(NATIVE_OWNER_SEND_SCOPE, entryName)) continue;
    matched = true;
    const tokenTypes = typeof rawEntry === 'string' ? undefined : asRecord(rawEntry)?.token_types;
    if (Array.isArray(tokenTypes)) {
      if (tokenTypes.includes('user')) {
        confirmedUserBucket = true;
        break;
      }
      explicitlyNonUserBucket = true;
    }
  }

  if (confirmedUserBucket) {
    return { state: 'supported', scopeConsoleUrl };
  }
  if (matched && explicitlyNonUserBucket) {
    return { state: 'unsupported', reason: 'user_token_type_missing', scopeConsoleUrl };
  }
  if (matched) {
    // Legacy application/v6/applications shape omitted `token_types`: attempt
    // read-only corroboration via `application/v6/scopes`; if unavailable or
    // still ambiguous, remain honestly `unknown`.
    const scopesFallback = await (deps.fetchApplicationScopes ?? defaultFetchApplicationScopes)(bot, signal);
    if (scopesFallback.ok) {
      const fbBody = asRecord(scopesFallback.payload);
      const fbScopes = fbBody?.code === 0 ? asRecord(fbBody.data)?.scopes : undefined;
      if (Array.isArray(fbScopes)) {
        const hit = fbScopes.some(rawItem => {
          const item = asRecord(rawItem);
          const name = nonEmptyString(item?.scope_name);
          const scopeType = nonEmptyString(item?.scope_type);
          const grantStatus = item?.grant_status;
          return !!name
            && larkScopeSatisfies(NATIVE_OWNER_SEND_SCOPE, name)
            && (scopeType === 'user')
            && (grantStatus === 1 || grantStatus === 2);
        });
        if (hit) return { state: 'supported', scopeConsoleUrl };
      }
    }
    return { state: 'unknown', reason: 'token_type_unconfirmed', scopeConsoleUrl };
  }

  // Scope absent from currently online app scopes — check read-only whether it
  // is queued in an app version currently under enterprise admin review.
  try {
    const review = await (deps.lookupAppVersionReview ?? lookupAppVersionReview)(
      bot.larkAppId,
      bot.larkAppSecret,
      brand,
      {
        signal,
        budgetMs: Math.min(timeoutMs, 4_000),
        openApiBaseUrl: bot.openApiBaseUrl,
        clientAssertion: bot.clientAssertion,
        larkTransport: bot.larkTransport,
      },
    );
    if (reviewHoldsScopes(review, SEND_AS_USER_OAUTH_SCOPES)) {
      return {
        state: 'pending_review',
        reason: 'app_version_in_review',
        ...(review.version ? { reviewVersion: review.version } : {}),
        scopeConsoleUrl,
      };
    }
  } catch {
    // Ignore read-only review lookup failure; absence from online scopes stands.
  }
  return { state: 'unsupported', reason: 'scope_not_granted_on_app', scopeConsoleUrl };
}

async function probeUserAuth(
  bot: NativeOwnerSendProbeBot,
  brand: Brand,
  owner: NativeOwnerProbeIdentity,
  deps: NativeOwnerSendProbeDeps,
  signal: AbortSignal,
  timeoutMs: number,
  liveVerify: boolean,
): Promise<NativeOwnerSendUserAuthSnapshot> {
  if (owner.state === 'ambiguous') {
    return {
      state: 'owner_ambiguous',
      reason: 'multiple_owners_configured',
      liveVerified: false,
      hasScopeMetadata: false,
      explicitlyRequestedOnDemand: false,
    };
  }
  if (owner.state !== 'resolved' || !isUsableOpenId(owner.openId)) {
    return {
      state: 'owner_unresolved',
      reason: 'strict_owner_missing',
      liveVerified: false,
      hasScopeMetadata: false,
      explicitlyRequestedOnDemand: false,
    };
  }
  const openId = owner.openId;
  const meta = (deps.inspectTokenMetadata ?? inspectUserTokenMetadata)(
    bot.larkAppId,
    brand,
    openId,
    SEND_AS_USER_OAUTH_SCOPES,
  );
  if (!meta) {
    return {
      state: 'unknown',
      reason: 'token_store_unreadable',
      liveVerified: false,
      hasScopeMetadata: false,
      explicitlyRequestedOnDemand: false,
    };
  }
  if (!meta.exists) {
    return {
      state: 'not_authorized',
      reason: 'no_user_token',
      liveVerified: false,
      hasScopeMetadata: false,
      explicitlyRequestedOnDemand: false,
    };
  }
  if (!meta.accessValid && !meta.refreshValid) {
    return {
      state: 'expired',
      reason: 'token_and_refresh_expired',
      liveVerified: false,
      hasScopeMetadata: meta.hasScopeMetadata,
      explicitlyRequestedOnDemand: meta.explicitlyRequestedOnDemand,
      ...(meta.expiresAt ? { expiresAt: meta.expiresAt } : {}),
      ...(meta.refreshExpiresAt ? { refreshExpiresAt: meta.refreshExpiresAt } : {}),
      ...(meta.userName ? { authorizedUserName: meta.userName } : {}),
    };
  }
  if (!meta.hasScopeMetadata) {
    // Mere token existence without scope metadata is NEVER evidence of authorization.
    return {
      state: 'unknown',
      reason: 'missing_scope_metadata',
      liveVerified: false,
      hasScopeMetadata: false,
      explicitlyRequestedOnDemand: false,
      ...(meta.expiresAt ? { expiresAt: meta.expiresAt } : {}),
      ...(meta.refreshExpiresAt ? { refreshExpiresAt: meta.refreshExpiresAt } : {}),
      ...(meta.userName ? { authorizedUserName: meta.userName } : {}),
    };
  }
  if (meta.missingRequiredScopes.length > 0) {
    return {
      state: 'missing_scope',
      reason: 'send_as_user_scope_not_granted',
      liveVerified: false,
      hasScopeMetadata: true,
      explicitlyRequestedOnDemand: meta.explicitlyRequestedOnDemand,
      ...(meta.expiresAt ? { expiresAt: meta.expiresAt } : {}),
      ...(meta.refreshExpiresAt ? { refreshExpiresAt: meta.refreshExpiresAt } : {}),
      ...(meta.userName ? { authorizedUserName: meta.userName } : {}),
    };
  }

  if (!liveVerify) {
    return {
      state: 'authorized',
      liveVerified: false,
      hasScopeMetadata: true,
      explicitlyRequestedOnDemand: meta.explicitlyRequestedOnDemand,
      ...(meta.expiresAt ? { expiresAt: meta.expiresAt } : {}),
      ...(meta.refreshExpiresAt ? { refreshExpiresAt: meta.refreshExpiresAt } : {}),
      ...(meta.userName ? { authorizedUserName: meta.userName } : {}),
    };
  }

  // Live read-only verification: ensure token resolves (refreshing only if near
  // expiry), re-check scope snapshot, and verify liveness + open_id binding via
  // `GET /open-apis/authen/v1/user_info` (zero side effects).
  let resolved: { accessToken: string; scopes?: string[] } | null;
  try {
    resolved = await (deps.resolveToken ?? resolveUserTokenWithScopes)(
      bot.larkAppId,
      bot.larkAppSecret,
      brand,
      openId,
      signal,
      bot.openApiBaseUrl,
      bot.clientAssertion,
    );
  } catch (error) {
    if (signal.aborted || (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'))) {
      return {
        state: 'probe_failed',
        reason: 'timeout',
        liveVerified: false,
        hasScopeMetadata: true,
        explicitlyRequestedOnDemand: meta.explicitlyRequestedOnDemand,
      };
    }
    return {
      state: 'probe_failed',
      reason: 'token_resolve_error',
      liveVerified: false,
      hasScopeMetadata: true,
      explicitlyRequestedOnDemand: meta.explicitlyRequestedOnDemand,
    };
  }
  if (!resolved?.accessToken) {
    // Refresh failed or token disappeared while resolving -> revoked/expired.
    return {
      state: 'revoked',
      reason: 'token_refresh_rejected_or_revoked',
      liveVerified: false,
      hasScopeMetadata: true,
      explicitlyRequestedOnDemand: meta.explicitlyRequestedOnDemand,
      ...(meta.expiresAt ? { expiresAt: meta.expiresAt } : {}),
      ...(meta.refreshExpiresAt ? { refreshExpiresAt: meta.refreshExpiresAt } : {}),
    };
  }
  const hasLiveScope = (resolved.scopes ?? []).some(candidate =>
    larkScopeSatisfies(NATIVE_OWNER_SEND_SCOPE, candidate));
  if (!hasLiveScope) {
    return {
      state: 'missing_scope',
      reason: 'send_as_user_scope_lost_on_refresh',
      liveVerified: false,
      hasScopeMetadata: true,
      explicitlyRequestedOnDemand: false,
    };
  }

  const origin = larkHosts(brand, bot.openApiBaseUrl).openApi;
  let infoResp: { status: number; json: unknown };
  try {
    infoResp = await (deps.fetchUserInfo ?? defaultFetchUserInfo)(origin, resolved.accessToken, signal, timeoutMs);
  } catch (error) {
    const aborted = signal.aborted || (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'));
    return {
      state: 'probe_failed',
      reason: aborted ? 'timeout' : 'network',
      liveVerified: false,
      hasScopeMetadata: true,
      explicitlyRequestedOnDemand: meta.explicitlyRequestedOnDemand,
      ...(meta.expiresAt ? { expiresAt: meta.expiresAt } : {}),
      ...(meta.refreshExpiresAt ? { refreshExpiresAt: meta.refreshExpiresAt } : {}),
    };
  }

  const rec = asRecord(infoResp.json);
  const code = typeof rec?.code === 'number' ? rec.code : undefined;
  if (infoResp.status === 401 || infoResp.status === 403 || (code !== undefined && REVOKED_USER_TOKEN_CODES.has(code))) {
    return {
      state: 'revoked',
      reason: code !== undefined ? `lark_code_${code}` : `http_${infoResp.status}`,
      liveVerified: false,
      hasScopeMetadata: true,
      explicitlyRequestedOnDemand: meta.explicitlyRequestedOnDemand,
      ...(meta.expiresAt ? { expiresAt: meta.expiresAt } : {}),
      ...(meta.refreshExpiresAt ? { refreshExpiresAt: meta.refreshExpiresAt } : {}),
    };
  }
  if (infoResp.status < 200 || infoResp.status >= 300 || !rec || code !== 0) {
    return {
      state: 'probe_failed',
      reason: code !== undefined ? `lark_code_${code}` : `http_${infoResp.status}`,
      liveVerified: false,
      hasScopeMetadata: true,
      explicitlyRequestedOnDemand: meta.explicitlyRequestedOnDemand,
    };
  }
  const data = asRecord(rec.data);
  const liveOpenId = nonEmptyString(data?.open_id);
  if (!liveOpenId) {
    return {
      state: 'unknown',
      reason: 'user_info_missing_open_id',
      liveVerified: false,
      hasScopeMetadata: true,
      explicitlyRequestedOnDemand: meta.explicitlyRequestedOnDemand,
    };
  }
  if (liveOpenId !== openId) {
    return {
      state: 'identity_mismatch',
      reason: 'user_token_owner_mismatch',
      liveVerified: false,
      hasScopeMetadata: true,
      explicitlyRequestedOnDemand: meta.explicitlyRequestedOnDemand,
    };
  }
  const tenantKey = nonEmptyString(data?.tenant_key);
  const liveName = nonEmptyString(data?.name) ?? meta.userName;
  const refreshedMeta = (deps.inspectTokenMetadata ?? inspectUserTokenMetadata)(
    bot.larkAppId,
    brand,
    openId,
    SEND_AS_USER_OAUTH_SCOPES,
  );
  return {
    state: 'authorized',
    liveVerified: true,
    hasScopeMetadata: true,
    explicitlyRequestedOnDemand: refreshedMeta?.explicitlyRequestedOnDemand ?? meta.explicitlyRequestedOnDemand,
    ...(refreshedMeta?.expiresAt ?? meta.expiresAt ? { expiresAt: refreshedMeta?.expiresAt ?? meta.expiresAt } : {}),
    ...(refreshedMeta?.refreshExpiresAt ?? meta.refreshExpiresAt ? { refreshExpiresAt: refreshedMeta?.refreshExpiresAt ?? meta.refreshExpiresAt } : {}),
    ...(liveName ? { authorizedUserName: liveName } : {}),
    ...(tenantKey ? { tenantKey } : {}),
  };
}

async function probePlatformCompatibility(
  bot: NativeOwnerSendProbeBot,
  owner: NativeOwnerProbeIdentity,
  deps: NativeOwnerSendProbeDeps,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<NativeOwnerSendPlatformChannelSnapshot> {
  const platformUrl = bot.larkTransport?.mode === 'hosted' ? bot.larkTransport.platformUrl : undefined;
  const binding = (deps.readBinding ?? defaultReadBinding)(platformUrl);
  if (!binding) {
    return {
      bound: false,
      state: 'unbound',
      sendAsUserSupported: false,
      userAuthorizedSendAsUser: false,
    };
  }
  const hasUnion = typeof owner.unionId === 'string' && /^on_[A-Za-z0-9_-]{1,125}$/.test(owner.unionId);
  let probe: LarkCapabilitiesProbe;
  try {
    probe = await (deps.probePlatform ?? probeLarkCapabilities)(
      hasUnion ? { unionId: owner.unionId } : {},
      { binding, timeoutMs: Math.min(timeoutMs, 5_000), signal },
    );
  } catch {
    return {
      bound: true,
      state: 'probe_failed',
      sendAsUserSupported: false,
      userAuthorizedSendAsUser: false,
      reason: 'network',
    };
  }
  if (!probe.bound) {
    return {
      bound: false,
      state: 'unbound',
      sendAsUserSupported: false,
      userAuthorizedSendAsUser: false,
      ...(probe.reason ? { reason: probe.reason } : {}),
    };
  }
  if (probe.reason === 'not_deployed') {
    return {
      bound: true,
      state: 'unsupported',
      sendAsUserSupported: false,
      userAuthorizedSendAsUser: false,
      reason: 'not_deployed',
    };
  }
  if (probe.reason && probe.reason !== 'lark_user_scopes_unknown') {
    return {
      bound: true,
      state: 'probe_failed',
      sendAsUserSupported: false,
      userAuthorizedSendAsUser: false,
      reason: probe.reason,
    };
  }
  if (probe.larkUserScopesStatus !== 'known') {
    return {
      bound: true,
      state: 'unknown',
      sendAsUserSupported: false,
      userAuthorizedSendAsUser: false,
      reason: probe.larkUserScopesError ?? 'lark_user_scopes_unknown',
    };
  }
  if (!probe.sendAsUserSupported) {
    return {
      bound: true,
      state: 'unsupported',
      sendAsUserSupported: false,
      userAuthorizedSendAsUser: false,
      reason: 'platform_send_as_user_unsupported',
    };
  }
  if (!hasUnion) {
    return {
      bound: true,
      state: 'owner_union_missing',
      sendAsUserSupported: true,
      userAuthorizedSendAsUser: false,
      reason: 'owner_union_id_required',
      ...(probe.platformCredentialsUrl ? { authorizeUrl: probe.platformCredentialsUrl } : {}),
    };
  }
  if (ownerSendReady(probe)) {
    return {
      bound: true,
      state: 'ready',
      sendAsUserSupported: true,
      userAuthorizedSendAsUser: true,
      ...(probe.platformCredentialsUrl ? { authorizeUrl: probe.platformCredentialsUrl } : {}),
    };
  }
  return {
    bound: true,
    state: 'needs_authorization',
    sendAsUserSupported: true,
    userAuthorizedSendAsUser: false,
    ...(probe.larkUserScopesError ? { reason: probe.larkUserScopesError } : {}),
    ...(probe.platformCredentialsUrl ? { authorizeUrl: probe.platformCredentialsUrl } : {}),
  };
}

function deriveOverallState(input: {
  switchState: NativeOwnerSendSwitchState;
  owner: NativeOwnerProbeIdentity;
  appSupport: NativeOwnerSendAppSupportSnapshot;
  userAuth: NativeOwnerSendUserAuthSnapshot;
  platformChannel: NativeOwnerSendPlatformChannelSnapshot;
}): {
  overall: NativeOwnerSendOverallState;
  activeChannel: 'private-bot' | 'platform' | null;
  canSend: boolean;
  directReady: boolean;
  platformReady: boolean;
} {
  const { switchState, owner, appSupport, userAuth, platformChannel } = input;
  const directConfirmedReady = appSupport.state === 'supported' && userAuth.state === 'authorized';
  // Direct send is permitted when the live user token carries send_as_user and
  // app support is NOT positively proven unsupported/pending_review; however
  // overall status remains honestly `app_support_unknown` when app scopes could
  // not be read (e.g. missing self_manage).
  const directUsableWithUnknownApp = appSupport.state === 'unknown'
    && userAuth.state === 'authorized'
    && userAuth.liveVerified === true;
  const directReady = directConfirmedReady || directUsableWithUnknownApp;
  const platformReady = platformChannel.state === 'ready';
  const activeChannel: 'private-bot' | 'platform' | null = switchState !== 'enabled'
    ? null
    : directConfirmedReady
      ? 'private-bot'
      : platformReady
        ? 'platform'
        : directUsableWithUnknownApp
          ? 'private-bot'
          : null;
  const canSend = switchState === 'enabled' && activeChannel !== null;

  if (switchState === 'disabled') {
    return { overall: 'disabled_by_switch', activeChannel: null, canSend: false, directReady, platformReady };
  }
  if (directConfirmedReady || platformReady) {
    return {
      overall: switchState === 'enabled' ? 'ready' : 'switch_not_enabled',
      activeChannel,
      canSend,
      directReady,
      platformReady,
    };
  }
  if (directUsableWithUnknownApp) {
    return {
      overall: switchState === 'enabled' ? 'app_support_unknown' : 'switch_not_enabled',
      activeChannel,
      canSend,
      directReady,
      platformReady,
    };
  }
  if (owner.state !== 'resolved') {
    return { overall: 'owner_unresolved', activeChannel: null, canSend: false, directReady, platformReady };
  }
  if (appSupport.state === 'pending_review') {
    return { overall: 'app_pending_review', activeChannel: null, canSend: false, directReady, platformReady };
  }
  if (appSupport.state === 'unsupported') {
    return { overall: 'app_unsupported', activeChannel: null, canSend: false, directReady, platformReady };
  }
  if (
    userAuth.state === 'not_authorized'
    || userAuth.state === 'missing_scope'
    || userAuth.state === 'expired'
    || userAuth.state === 'revoked'
    || userAuth.state === 'identity_mismatch'
  ) {
    return { overall: 'needs_authorization', activeChannel: null, canSend: false, directReady, platformReady };
  }
  if (appSupport.state === 'probe_failed' || userAuth.state === 'probe_failed') {
    return { overall: 'probe_failed', activeChannel: null, canSend: false, directReady, platformReady };
  }
  if (appSupport.state === 'unknown') {
    return { overall: 'app_support_unknown', activeChannel: null, canSend: false, directReady, platformReady };
  }
  return { overall: 'unknown', activeChannel: null, canSend: false, directReady, platformReady };
}

export async function probeNativeOwnerSendCapability(
  input: {
    bot: NativeOwnerSendProbeBot;
    owner: NativeOwnerProbeIdentity;
    liveVerify?: boolean;
    includePlatform?: boolean;
    signal?: AbortSignal;
  },
  deps: NativeOwnerSendProbeDeps = {},
): Promise<NativeOwnerSendProbeSnapshot> {
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const brand = normalizeBrand(input.bot.brand);
  const switchState = resolveNativeOwnerSendSwitchState(input.bot);
  const nativeOwnerSendEnabled = switchState === 'enabled' ? true : switchState === 'disabled' ? false : null;
  const legacyCompat = describeLegacyNativeOwnerSendCompat(input.bot, deps.readGlobalConfig?.());
  const transportMode = input.bot.larkTransport?.mode === 'hosted' ? 'hosted' : 'direct';

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('probe_timeout', 'TimeoutError')), timeoutMs);
  timer.unref?.();
  const onParentAbort = () => controller.abort(input.signal?.reason ?? new DOMException('aborted', 'AbortError'));
  if (input.signal) {
    if (input.signal.aborted) onParentAbort();
    else input.signal.addEventListener('abort', onParentAbort, { once: true });
  }

  try {
    const [appSupport, userAuth, platformChannel] = await Promise.all([
      probeAppSupport(input.bot, brand, deps, controller.signal, timeoutMs),
      probeUserAuth(input.bot, brand, input.owner, deps, controller.signal, timeoutMs, input.liveVerify !== false),
      input.includePlatform === false
        ? Promise.resolve<NativeOwnerSendPlatformChannelSnapshot>({
            bound: false,
            state: 'unbound',
            sendAsUserSupported: false,
            userAuthorizedSendAsUser: false,
          })
        : probePlatformCompatibility(input.bot, input.owner, deps, controller.signal, timeoutMs),
    ]);
    const derived = deriveOverallState({
      switchState,
      owner: input.owner,
      appSupport,
      userAuth,
      platformChannel,
    });
    return {
      appId: input.bot.larkAppId,
      brand,
      transportMode,
      probedAt: now(),
      requiredScope: NATIVE_OWNER_SEND_SCOPE,
      switchState,
      nativeOwnerSendEnabled,
      legacyCompat,
      owner: input.owner,
      appSupport,
      userAuth,
      platformChannel,
      ...derived,
    };
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', onParentAbort);
  }
}

interface CacheRecord {
  key: string;
  epoch: number;
  at: number;
  snapshot: NativeOwnerSendProbeSnapshot;
}

const DEFAULT_CACHE_TTL_MS = 30_000;
const MAX_CACHE_ENTRIES = 64;

/**
 * Per-(appId, owner, authEpoch, transport) read-only probe cache with in-flight
 * deduplication and monotonic epoch invalidation.
 *
 * Prevents:
 * - excessive background/repeat probing (30s TTL when `refresh` is false);
 * - stale responses overwriting a newer owner/switch/token epoch;
 * - cross-Bot contamination.
 */
export class NativeOwnerSendProbeCoordinator {
  private readonly cache = new Map<string, CacheRecord>();
  private readonly inFlight = new Map<string, { epoch: number; promise: Promise<NativeOwnerSendProbeSnapshot> }>();
  private epoch = 0;

  constructor(
    private readonly deps: NativeOwnerSendProbeDeps = {},
    private readonly ttlMs = DEFAULT_CACHE_TTL_MS,
  ) {}

  private cacheKey(bot: NativeOwnerSendProbeBot, owner: NativeOwnerProbeIdentity, includePlatform: boolean): string {
    const authEpoch = owner.state === 'resolved' && owner.openId
      ? (this.deps.readUserTokenEpoch ?? getUserTokenEpoch)(bot.larkAppId, owner.openId)
      : 0;
    return JSON.stringify([
      bot.larkAppId,
      normalizeBrand(bot.brand),
      bot.openApiBaseUrl ?? '',
      bot.larkTransport?.mode ?? 'direct',
      bot.larkTransport?.mode === 'hosted' ? bot.larkTransport.platformUrl ?? '' : '',
      bot.nativeOwnerSendEnabled ?? null,
      bot.steward?.enabled === true,
      owner.state,
      owner.openId ?? '',
      owner.unionId ?? '',
      authEpoch,
      includePlatform,
    ]);
  }

  invalidate(appId?: string): void {
    this.epoch += 1;
    if (!appId) {
      this.cache.clear();
      return;
    }
    for (const [key, entry] of this.cache) {
      if (entry.snapshot.appId === appId) this.cache.delete(key);
    }
  }

  async probe(input: {
    bot: NativeOwnerSendProbeBot;
    owner: NativeOwnerProbeIdentity;
    refresh?: boolean;
    includePlatform?: boolean;
    signal?: AbortSignal;
  }): Promise<NativeOwnerSendProbeSnapshot> {
    const now = this.deps.now ?? Date.now;
    const includePlatform = input.includePlatform !== false;
    const key = this.cacheKey(input.bot, input.owner, includePlatform);
    const waitForSignal = (promise: Promise<NativeOwnerSendProbeSnapshot>): Promise<NativeOwnerSendProbeSnapshot> => {
      if (!input.signal) return promise;
      if (input.signal.aborted) {
        return Promise.reject(input.signal.reason ?? new DOMException('aborted', 'AbortError'));
      }
      return new Promise<NativeOwnerSendProbeSnapshot>((resolve, reject) => {
        const onAbort = () => reject(input.signal?.reason ?? new DOMException('aborted', 'AbortError'));
        input.signal!.addEventListener('abort', onAbort, { once: true });
        promise.then(
          value => { input.signal!.removeEventListener('abort', onAbort); resolve(value); },
          err => { input.signal!.removeEventListener('abort', onAbort); reject(err); },
        );
      });
    };
    if (!input.refresh) {
      const cached = this.cache.get(key);
      if (cached && now() - cached.at < this.ttlMs) {
        return cached.snapshot;
      }
      const existing = this.inFlight.get(key);
      if (existing && existing.epoch === this.epoch) {
        return waitForSignal(existing.promise);
      }
    } else {
      this.epoch += 1;
      this.cache.delete(key);
    }
    const requestEpoch = this.epoch;
    // Decouple shared in-flight work from individual caller abort signals so one
    // waiter cancelling cannot poison deduplicated sibling callers.
    const pending = probeNativeOwnerSendCapability({
      bot: input.bot,
      owner: input.owner,
      liveVerify: true,
      includePlatform,
    }, this.deps).then(snapshot => {
      // Only cache if epoch has not moved (no owner switch, revocation, or config write mid-flight)
      // and no dimension failed transiently.
      const stillCurrent = requestEpoch === this.epoch
        && this.cacheKey(input.bot, input.owner, includePlatform) === key;
      if (
        stillCurrent
        && snapshot.appSupport.state !== 'probe_failed'
        && snapshot.userAuth.state !== 'probe_failed'
        && snapshot.platformChannel.state !== 'probe_failed'
      ) {
        this.cache.set(key, { key, epoch: requestEpoch, at: now(), snapshot });
        while (this.cache.size > MAX_CACHE_ENTRIES) {
          const oldest = this.cache.keys().next().value;
          if (oldest === undefined) break;
          this.cache.delete(oldest);
        }
      }
      return snapshot;
    });
    const tracked = pending.finally(() => {
      if (this.inFlight.get(key)?.promise === tracked) {
        this.inFlight.delete(key);
      }
    });
    this.inFlight.set(key, { epoch: requestEpoch, promise: tracked });
    return waitForSignal(tracked);
  }
}
