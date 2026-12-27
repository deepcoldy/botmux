import { effectiveBotDisplayName, getBot, getBotClient, getOwnerOpenId } from '../bot-registry.js';
import { botAppUserOAuthConfigured, boundLarkPlatformPolicy, platformIncrementalAuthorizeUrl, resolveBoundLarkUserCredential } from '../core/lark-tool-platform-credential.js';
import { platformAuthorizeUrl } from '../core/platform-credential-source.js';
import { askPlatformToAuthorize } from '../core/platform-authorization-request.js';
import { hasReason, NOT_AUTHORIZED_REASONS } from '../core/refusal-reasons.js';
import { AuthLinkWriteCancelledError, authLinkButtonCard } from '../core/auth-link-delivery.js';
import {
  deliverUserAuthorizationCard,
  registerUserAuthorizationCardRecoveryHandler,
  type UserAuthorizationCardRecoveryBinding,
} from '../core/user-authorization-card.js';
import { larkGet } from '../im/lark/lark-get.js';
import { chatAppLink, larkHosts, normalizeBrand, type Brand } from '../im/lark/lark-runtime-hosts.js';
import { sendUserMessage } from '../im/lark/client.js';
import { syncHostedOAuthTransport } from '../im/lark/hosted/hosted-oauth-client.js';
import { resolveUserToken, generateAuthUrl, trackAuthorizationCodeRequest, type UserAuthorizationRequest } from '../utils/user-token.js';
import { logger } from '../utils/logger.js';
import { localeForBot, t } from '../i18n/index.js';
import { FOLLOW_SCOPES } from './owner-group-follow-policy.js';
import { createOwnerGroupFollower, OwnerGroupFollowError } from './owner-group-follow.js';

const AUTH_CODES = new Set([99991661, 99991663, 99991664, 99991668, 99991672, 99991677, 99991679]);

/**
 * Safety ceiling for one complete chat-list traversal. The OpenAPI caps
 * page_size at 100, so 2000 pages can carry 200,000 records — far beyond any
 * real owner's retained history (the listing also keeps dissolved groups).
 * The former hard-coded 100 pages (10,000 records) aborted the first baseline
 * scan for heavy accounts forever. Cursor-repeat detection is the primary
 * infinite-loop guard; this ceiling only backstops a cursor stream that keeps
 * minting fresh tokens.
 */
export const OWNER_FOLLOW_CHAT_PAGE_LIMIT = 2_000;
/** Bounded per-page retries for rate-limit responses inside one traversal. */
export const OWNER_FOLLOW_PAGE_RATE_LIMIT_RETRIES = 2;
/** Backoff before the 1st/2nd rate-limit retry (ms); indexed by attempt. */
const RATE_LIMIT_BACKOFF_MS = [500, 1_500] as const;

/**
 * Stable order for the two authoritative full chat snapshots. Create time is
 * immutable, so cursor pages cannot shift records between requests.
 * ByActiveTimeDesc is unsafe here: active-time order changes mid-traversal
 * (a group receives a message and jumps toward the front), so the cursor walk
 * can skip that group while the response still ends with has_more=false.
 * The Feishu chat-list doc warns the skipped group must be refetched from
 * page 1; an undetected skip excludes an old group from the baseline and the
 * next round misclassifies it as newly joined and invites the bot.
 */
const OWNER_FOLLOW_CHAT_SORT_TYPE = 'ByCreateTimeAsc' as const;

/** Internal cancellation: the follower releases, rather than retains, its notice claim. */
class OwnerGroupFollowNotificationCancelled extends AuthLinkWriteCancelledError {}

function apiData(json: any, status = 200): any {
  if (status >= 200 && status < 300 && json?.code === 0) return json.data;
  if (status >= 200 && status < 300 && !Number.isFinite(json?.code)) {
    // Valid JSON is not necessarily a valid Feishu envelope. A malformed 2xx
    // response is just as unknown as an unparseable success body, not a
    // permanent business failure.
    throw new Error('owner group follow malformed API response');
  }
  const authorization = status === 401 || status === 403 || AUTH_CODES.has(json?.code);
  const rateLimited = status === 429 || json?.code === 99991400;
  throw new OwnerGroupFollowError(
    authorization || rateLimited || status >= 500 || json?.code === 232019, authorization,
    json?.code === 99991672 ? { authorizationRequired: true } : undefined,
    rateLimited ? { rateLimited: true } : undefined,
  );
}

function normalizeTransportError(error: unknown): unknown {
  if (error instanceof OwnerGroupFollowError) return error;
  const response = (error as any)?.response;
  if (typeof response?.status === 'number') {
    try { apiData(response.data, response.status); }
    catch (normalized) { return normalized; }
  }
  return error;
}

export interface OwnerFollowChatItem {
  chatId: string;
  name?: string;
  description?: string;
}

export type OwnerFollowPageSleep = (ms: number, signal?: AbortSignal) => Promise<void>;

export interface OwnerFollowChatPageOptions {
  /** Hard ceiling on pages fetched by one traversal. Defaults to the high safety limit. */
  maxPages?: number;
  /** Cancellation signal; also aborts rate-limit backoff waits promptly. */
  signal?: AbortSignal;
  /** Sleep hook for tests; production uses a timer-backed abortable sleep. */
  sleep?: OwnerFollowPageSleep;
  /** Extra attempts for a single rate-limited page (default 2). */
  rateLimitRetries?: number;
}

function positiveSafeInteger(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive safe integer`);
  return value;
}

function defaultPageSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('owner group follow pagination aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error('owner group follow pagination aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Whether a rejection is a rate-limit failure classified by this module. */
function isRateLimitFailure(error: unknown): boolean {
  const normalized = normalizeTransportError(error);
  return normalized instanceof OwnerGroupFollowError && normalized.detail?.rateLimited === true;
}

/** Fetch one page, retrying only rate-limited responses with bounded backoff. */
async function fetchChatPageData(
  page: (cursor?: string) => Promise<any>,
  cursor: string | undefined,
  options: Required<Pick<OwnerFollowChatPageOptions, 'sleep' | 'rateLimitRetries'>> & Pick<OwnerFollowChatPageOptions, 'signal'>,
): Promise<any> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return apiData(await page(cursor));
    } catch (error) {
      if (!isRateLimitFailure(error) || attempt >= options.rateLimitRetries) throw error;
      const delay = RATE_LIMIT_BACKOFF_MS[Math.min(attempt, RATE_LIMIT_BACKOFF_MS.length - 1)];
      await options.sleep(delay, options.signal);
    }
  }
}

export async function* ownerFollowChatPages(
  page: (cursor?: string) => Promise<any>,
  options: OwnerFollowChatPageOptions = {},
): AsyncGenerator<{ chats: OwnerFollowChatItem[]; hasMore: boolean }> {
  const maxPages = positiveSafeInteger(options.maxPages, OWNER_FOLLOW_CHAT_PAGE_LIMIT, 'owner follow page limit');
  const rateLimitRetries = positiveSafeInteger(
    options.rateLimitRetries, OWNER_FOLLOW_PAGE_RATE_LIMIT_RETRIES, 'owner follow rate-limit retries',
  );
  const sleep = options.sleep ?? defaultPageSleep;
  const signal = options.signal;
  const seen = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let pagesFetched = 0;
  let recordsScanned = 0;
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    const data = await fetchChatPageData(page, cursor, { sleep, rateLimitRetries, signal });
    pagesFetched += 1;
    if (!data || !Array.isArray(data.items)) {
      throw new OwnerGroupFollowError(true, false, undefined, {
        message: `owner group follow chat listing returned a malformed page at page ${pagesFetched}`,
      });
    }
    recordsScanned += data.items.length;
    const chats: OwnerFollowChatItem[] = [];
    for (const item of data.items) {
      if (typeof item?.chat_id !== 'string' || !/^oc_[A-Za-z0-9_-]+$/.test(item.chat_id)) {
        throw new OwnerGroupFollowError(true, false, undefined, {
          message: `owner group follow chat listing returned an invalid chat id at page ${pagesFetched}`,
        });
      }
      // The listing retains dissolved groups for chat history; member APIs
      // reject them, so they must never become invitation candidates.
      if (item.chat_type === 'p2p' || item.chat_status === 'dissolved' || item.chat_status === 'dissolved_save' || seen.has(item.chat_id)) continue;
      seen.add(item.chat_id);
      chats.push({
        chatId: item.chat_id,
        name: typeof item.name === 'string' ? item.name : undefined,
        description: typeof item.description === 'string' ? item.description : undefined,
      });
    }
    if (data.has_more === false) { yield { chats, hasMore: false }; return; }
    if (data.has_more !== true || typeof data.page_token !== 'string'
        || !data.page_token || cursors.has(data.page_token)) {
      throw new OwnerGroupFollowError(true, false, undefined, {
        message: `owner group follow chat listing pagination integrity failure at page ${pagesFetched}: missing or repeated page_token`,
      });
    }
    cursor = data.page_token;
    cursors.add(data.page_token);
    yield { chats, hasMore: true };
  }
  // Reaching the ceiling means the traversal never saw has_more=false. Throwing
  // (rather than returning the prefix) keeps the "complete snapshot only"
  // invariant: a partial baseline would make every later-page old group look
  // like a newly joined group and trigger mass invitations.
  throw new OwnerGroupFollowError(true, false, undefined, {
    message: `owner group follow chat listing reached the safety page limit of ${maxPages} pages after scanning ${recordsScanned} records; `
      + 'refusing to use a partial snapshot as the baseline (this guard only stops cursor loops; raise the limit for accounts with more retained chats)',
  });
}

/** Bound pagination: never return a partial snapshot to the diff engine. */
export async function listOwnerFollowChatItems(
  page: (cursor?: string) => Promise<any>, options?: OwnerFollowChatPageOptions,
): Promise<OwnerFollowChatItem[]> {
  const result: OwnerFollowChatItem[] = [];
  for await (const { chats } of ownerFollowChatPages(page, options)) result.push(...chats);
  return result;
}

export async function listOwnerFollowChats(
  page: (cursor?: string) => Promise<any>, options?: OwnerFollowChatPageOptions,
): Promise<string[]> {
  return (await listOwnerFollowChatItems(page, options)).map(chat => chat.chatId);
}

export async function callOwnerFollowApi(
  host: string, token: string, path: string, signal: AbortSignal, body?: unknown,
): Promise<any> {
  const response = await fetch(`${host}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const json = await (async () => {
    try { return await response.json(); }
    catch (error) {
      // Preserve HTTP authorization/retry classification for HTML or empty
      // gateway errors. A malformed success body stays an unknown outcome.
      if (response.status < 200 || response.status >= 300) apiData(undefined, response.status);
      throw error;
    }
  })();
  apiData(json, response.status);
  return json;
}

const OWNER_GROUP_FOLLOW_CARD_RECOVERY_KIND = 'owner-group-follow-v1';

interface OwnerGroupFollowRecoveryOrigin {
  brand: Brand;
  /** Exact credential policy at issuance; any edit invalidates the old card. */
  policyKey: string;
}

interface OwnerGroupFollowRuntimeRegistryEntry {
  wake(): Promise<void>;
}

const ownerGroupFollowRuntimes = new Map<string, OwnerGroupFollowRuntimeRegistryEntry>();

function ownerGroupFollowPolicyKey(triggerUserAuth: unknown): string {
  return JSON.stringify(triggerUserAuth) ?? 'undefined';
}

function ownerGroupFollowRecoveryOrigin(value: unknown): OwnerGroupFollowRecoveryOrigin | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (!Object.keys(candidate).every(key => ['brand', 'policyKey'].includes(key))) return null;
  if (candidate.brand !== 'feishu' && candidate.brand !== 'lark') return null;
  if (typeof candidate.policyKey !== 'string' || candidate.policyKey.length > 16_384) return null;
  return { brand: candidate.brand, policyKey: candidate.policyKey };
}

function ownerGroupFollowOriginCurrent(
  appId: string,
  ownerOpenId: string,
  origin: OwnerGroupFollowRecoveryOrigin,
): boolean {
  try {
    const cfg = getBot(appId).config;
    return cfg.larkAppId === appId && getOwnerOpenId(appId) === ownerOpenId
      && cfg.ownerGroupFollow?.enabled === true && !cfg.apiOnly
      && botAppUserOAuthConfigured(cfg) && boundLarkPlatformPolicy(cfg) !== 'platform-only'
      && normalizeBrand(cfg.brand) === origin.brand
      && ownerGroupFollowPolicyKey(cfg.triggerUserAuth) === origin.policyKey;
  } catch {
    return false;
  }
}

function ownerGroupFollowRecoveryCurrent(binding: UserAuthorizationCardRecoveryBinding): boolean {
  const origin = ownerGroupFollowRecoveryOrigin(binding.recovery.payload);
  return !!origin && ownerGroupFollowOriginCurrent(binding.appId, binding.openId, origin);
}

function issueOwnerGroupFollowAuthorization(
  appId: string,
  ownerOpenId: string,
  origin: OwnerGroupFollowRecoveryOrigin,
  isCurrent: () => boolean,
): UserAuthorizationRequest {
  if (!isCurrent() || !ownerGroupFollowOriginCurrent(appId, ownerOpenId, origin)) {
    throw new Error('owner_group_follow_authorization_origin_changed');
  }
  const cfg = getBot(appId).config;
  syncHostedOAuthTransport(cfg);
  const { authUrl, state } = generateAuthUrl(
    appId, cfg.larkAppSecret, normalizeBrand(cfg.brand), [...FOLLOW_SCOPES], ownerOpenId,
    cfg.openApiBaseUrl, cfg.clientAssertion,
  );
  return trackAuthorizationCodeRequest({
    appId,
    appSecret: cfg.larkAppSecret,
    brand: normalizeBrand(cfg.brand),
    openId: ownerOpenId,
    state,
    authUrl,
    isCurrent: () => isCurrent() && ownerGroupFollowOriginCurrent(appId, ownerOpenId, origin),
    ...(cfg.openApiBaseUrl ? { openApiBaseUrl: cfg.openApiBaseUrl } : {}),
    ...(cfg.clientAssertion ? { clientAssertion: cfg.clientAssertion } : {}),
  });
}

function resumeOwnerGroupFollowAuthorization(
  binding: UserAuthorizationCardRecoveryBinding,
): UserAuthorizationRequest {
  if (!ownerGroupFollowRecoveryCurrent(binding)) throw new Error('owner_group_follow_authorization_origin_changed');
  const cfg = getBot(binding.appId).config;
  syncHostedOAuthTransport(cfg);
  return trackAuthorizationCodeRequest({
    appId: binding.appId,
    appSecret: cfg.larkAppSecret,
    brand: normalizeBrand(cfg.brand),
    openId: binding.openId,
    state: binding.state,
    authUrl: binding.authUrl,
    scopes: binding.scopes,
    expiresAt: binding.expiresAt,
    isCurrent: () => ownerGroupFollowRecoveryCurrent(binding),
    ...(cfg.openApiBaseUrl ? { openApiBaseUrl: cfg.openApiBaseUrl } : {}),
    ...(cfg.clientAssertion ? { clientAssertion: cfg.clientAssertion } : {}),
  });
}

registerUserAuthorizationCardRecoveryHandler(OWNER_GROUP_FOLLOW_CARD_RECOVERY_KIND, {
  isCurrent: ownerGroupFollowRecoveryCurrent,
  resume: resumeOwnerGroupFollowAuthorization,
  restart: async binding => {
    const origin = ownerGroupFollowRecoveryOrigin(binding.recovery.payload);
    if (!origin || !ownerGroupFollowRecoveryCurrent(binding)) {
      throw new Error('owner_group_follow_authorization_origin_changed');
    }
    return issueOwnerGroupFollowAuthorization(
      binding.appId, binding.openId, origin, () => ownerGroupFollowRecoveryCurrent(binding),
    );
  },
  completed: async binding => {
    if (!ownerGroupFollowRecoveryCurrent(binding)) return false;
    // Startup restores cards before starting this service. In that window the
    // service's existing immediate start tick is the continuation; an online
    // completion instead wakes the currently registered live follower.
    await ownerGroupFollowRuntimes.get(binding.appId)?.wake();
    return ownerGroupFollowRecoveryCurrent(binding);
  },
});

function ownerGroupFollowCardFailure(error: unknown): string {
  const rawName = error instanceof Error ? error.name : '';
  const name = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(rawName) ? rawName : 'Error';
  const candidate = (error as any)?.response?.data?.code ?? (error as any)?.code;
  return Number.isSafeInteger(candidate) ? `${name} (code ${candidate})` : name;
}

async function deliverLocalOwnerGroupFollowAuthorization(input: {
  appId: string;
  ownerOpenId: string;
  origin: OwnerGroupFollowRecoveryOrigin;
  notice: string;
  isCurrent: () => boolean;
  beforeWrite: () => void;
}): Promise<'delivered' | 'fallback' | 'cancelled' | 'unknown'> {
  if (!botAppUserOAuthConfigured(getBot(input.appId).config)) return 'fallback';
  let providerWriteStarted = false;
  const beforeWrite = () => {
    input.beforeWrite();
    // Once this fence succeeds, a later transport error or stop cannot prove
    // that Feishu did not accept the card. Preserve the notice dedup claim.
    providerWriteStarted = true;
  };
  try {
    const authorization = issueOwnerGroupFollowAuthorization(
      input.appId, input.ownerOpenId, input.origin, input.isCurrent,
    );
    const result = await deliverUserAuthorizationCard({
      appId: input.appId,
      botName: effectiveBotDisplayName(getBot(input.appId)),
      openId: input.ownerOpenId,
      locale: localeForBot(input.appId),
      notice: input.notice,
      privateChat: true,
      authorization,
      replyText: async () => undefined,
      replyCard: card => sendUserMessage(
        input.appId, input.ownerOpenId, card, 'interactive', undefined, undefined,
        { beforeWrite },
      ),
      isCurrent: input.isCurrent,
      beforeWrite,
      recovery: { kind: OWNER_GROUP_FOLLOW_CARD_RECOVERY_KIND, payload: { ...input.origin } },
    });
    if (result.delivery === 'cancelled_before_write') return providerWriteStarted ? 'unknown' : 'cancelled';
    if (['inline', 'dm', 'ephemeral', 'platform_dm'].includes(result.delivery)) return 'delivered';
    if (!input.isCurrent()) return providerWriteStarted ? 'unknown' : 'cancelled';
    logger.warn(`[owner-group-follow:${input.appId}] local authorization card was not delivered: ${result.delivery}`);
    return 'fallback';
  } catch (error) {
    if (providerWriteStarted) return 'unknown';
    if (error instanceof OwnerGroupFollowNotificationCancelled || !input.isCurrent()) return 'cancelled';
    logger.warn(`[owner-group-follow:${input.appId}] local authorization card failed: ${ownerGroupFollowCardFailure(error)}`);
    return 'fallback';
  }
}

/** A daemon-owned personal feature, independent of any CLI turn or credential env. */
export function startOwnerGroupFollow(appId: string, dataDir: string): { stop(): void } {
  let stopped = false;
  let authorizationSource: 'platform' | 'bot' = 'bot';
  const userApi: typeof callOwnerFollowApi = async (...args) => {
    try { return await callOwnerFollowApi(...args); }
    catch (error) {
      if (authorizationSource === 'platform' && error instanceof OwnerGroupFollowError && error.authorization) {
        throw new OwnerGroupFollowError(true, true, {
          authorizationSource: 'platform', authorizeUrl: platformAuthorizeUrl() ?? undefined,
          authorizationRequired: error.issue?.authorizationRequired,
          guidance: '中心化平台的用户授权或应用权限无法完成群操作，请在平台核对群列表和成员邀请权限。',
        });
      }
      throw error;
    }
  };
  const follower = createOwnerGroupFollower({
    appId, dataDir,
    context: () => {
      const cfg = getBot(appId).config;
      return {
        ownerOpenId: getOwnerOpenId(appId), brand: normalizeBrand(cfg.brand),
        config: cfg.apiOnly ? undefined : cfg.ownerGroupFollow, defaultOncallEnabled: cfg.defaultOncall?.enabled === true,
      };
    },
    token: async (ownerOpenId, signal) => {
      const cfg = getBot(appId).config;
      const policy = boundLarkPlatformPolicy(cfg);
      signal.throwIfAborted();
      const result = await resolveBoundLarkUserCredential({
        bot: cfg, openId: ownerOpenId, delegated: false,
        // An explicit bot setting authorizes this background feature. These
        // identifiers are for platform audit, never a fabricated user turn.
        sessionId: `owner-group-follow:${appId}`,
        botAppToken: id => resolveUserToken(appId, cfg.larkAppSecret, normalizeBrand(cfg.brand), id, signal, cfg.openApiBaseUrl),
      });
      signal.throwIfAborted();
      if (policy !== boundLarkPlatformPolicy(getBot(appId).config)) throw new OwnerGroupFollowError(true);
      if (!result.ok && result.reason === 'platform') {
        throw new OwnerGroupFollowError(true, true, {
          authorizationSource: 'platform', authorizeUrl: result.authorizeUrl, guidance: result.error,
          authorizationRequired: hasReason(result.error, NOT_AUTHORIZED_REASONS),
        });
      }
      if (!result.ok) return null;
      authorizationSource = result.issuer === 'platform' ? 'platform' : 'bot';
      return result.credential;
    },
    listChats: (token, signal) => {
      const host = larkHosts(normalizeBrand(getBot(appId).config.brand), getBot(appId).config.openApiBaseUrl).openApi;
      return listOwnerFollowChatItems(cursor => {
        // Create-time ascending is a stable cursor order (create time never
        // changes). Active-time descending can reorder groups between pages
        // and silently skip records, corrupting the complete baseline.
        const params = new URLSearchParams({
          page_size: '100', sort_type: OWNER_FOLLOW_CHAT_SORT_TYPE,
          ...(cursor ? { page_token: cursor } : {}),
        });
        return userApi(host, token, `/open-apis/im/v1/chats?${params}`, signal);
      }, { signal });
    },
    listBotChats: async signal => {
      try {
        return await listOwnerFollowChats(cursor => larkGet(getBotClient(appId), '/open-apis/im/v1/chats',
          { page_size: 100, sort_type: OWNER_FOLLOW_CHAT_SORT_TYPE, ...(cursor ? { page_token: cursor } : {}) },
          { signal, timeoutMs: 15_000 }), { signal });
      } catch (error) {
        const normalized = normalizeTransportError(error);
        if (normalized instanceof OwnerGroupFollowError && normalized.authorization) {
          throw new OwnerGroupFollowError(true, true, {
            authorizationSource: 'bot', guidance: '机器人应用无法读取自己所在的群列表，自动跟随暂时暂停。请检查应用的群列表读取权限；重新授权你的用户身份不能修复这项应用权限。',
          });
        }
        throw normalized;
      }
    },
    getChatUserCount: async (chatId, token, signal) => {
      const host = larkHosts(normalizeBrand(getBot(appId).config.brand), getBot(appId).config.openApiBaseUrl).openApi;
      const json = await userApi(host, token, `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`, signal);
      const rawCount: unknown = json.data?.user_count;
      const count = typeof rawCount === 'string' && /^\d+$/.test(rawCount) ? Number(rawCount) : rawCount;
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
        throw new Error('owner group follow invalid chat user count');
      }
      return count;
    },
    invite: async (chatId, token, signal) => {
      const host = larkHosts(normalizeBrand(getBot(appId).config.brand), getBot(appId).config.openApiBaseUrl).openApi;
      const json = await userApi(host, token,
        `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members?member_id_type=app_id&succeed_type=2`,
        signal, { id_list: [appId] });
      if (json.data?.invalid_id_list?.length || json.data?.not_existed_id_list?.length) throw new OwnerGroupFollowError(false);
      if (json.data?.pending_approval_id_list?.length) throw new OwnerGroupFollowError(false, false, { pendingApproval: true });
    },
    notify: async (ownerOpenId, chatId, issue, current) => {
      const cfg = getBot(appId).config;
      const policyKey = ownerGroupFollowPolicyKey(cfg.triggerUserAuth);
      const origin: OwnerGroupFollowRecoveryOrigin = { brand: normalizeBrand(cfg.brand), policyKey };
      const currentOwner = () => !stopped && current() && getOwnerOpenId(appId) === ownerOpenId
        && getBot(appId).config.ownerGroupFollow?.enabled === true && !getBot(appId).config.apiOnly;
      const platformAllowed = () => boundLarkPlatformPolicy(getBot(appId).config) !== 'off'
        && ownerGroupFollowPolicyKey(getBot(appId).config.triggerUserAuth) === policyKey;
      const localCardCurrent = () => currentOwner() && ownerGroupFollowOriginCurrent(appId, ownerOpenId, origin);
      const beforeWrite = () => {
        if (!currentOwner() || (issue?.authorizationSource === 'platform' && !platformAllowed())) {
          throw new OwnerGroupFollowNotificationCancelled();
        }
      };
      const beforeLocalCardWrite = () => {
        if (!localCardCurrent()) throw new OwnerGroupFollowNotificationCancelled();
      };
      if (!currentOwner()) return false;
      if (issue?.authorizationSource === 'platform' && !platformAllowed()) return false;
      let platformNotice: string | undefined;
      if (issue?.authorizationSource === 'platform' && issue.authorizationRequired) {
        const requested = await askPlatformToAuthorize({ botConfig: cfg, openId: ownerOpenId, scopes: FOLLOW_SCOPES });
        if (!currentOwner() || !platformAllowed()) return false;
        switch (requested.kind) {
          case 'sent': platformNotice = '自动跟随需要你的群操作授权。平台已私聊发送授权卡片，请在卡片中完成授权，后台会在下一次检查时继续。'; break;
          case 'ready': platformNotice = '平台确认你的授权已可用，自动跟随会在下一次检查时继续。'; break;
          case 'legacy': {
            const page = issue.authorizeUrl ?? platformAuthorizeUrl();
            if (!page) {
              platformNotice = '当前平台使用旧授权接口，但没有可用的授权入口，请联系平台维护者。';
              break;
            }
            let legacyUrl = page;
            try { legacyUrl = platformIncrementalAuthorizeUrl(page, FOLLOW_SCOPES); } catch { /* card validation below also fails closed */ }
            platformNotice = `当前平台使用旧授权接口，请打开授权入口补齐群操作授权：\n${legacyUrl}\n完成后后台会继续检查。`;
            try {
              const loc = localeForBot(appId);
              const card = authLinkButtonCard({
                title: t('auth_link.action_required_title', undefined, loc),
                text: t('owner_group_follow.auth_notice', undefined, loc),
                url: legacyUrl,
                buttonText: t('auth_link.platform_action_button', undefined, loc),
              });
              await sendUserMessage(appId, ownerOpenId, card, 'interactive', undefined, undefined, { beforeWrite });
              return true;
            } catch (error) {
              if (error instanceof OwnerGroupFollowNotificationCancelled || !currentOwner() || !platformAllowed()) return false;
              logger.warn(`[owner-group-follow:${appId}] legacy platform authorization card failed: ${ownerGroupFollowCardFailure(error)}`);
            }
            break;
          }
          case 'undeliverable': platformNotice = '平台未能把授权卡片送达你，自动跟随暂时暂停。请检查平台机器人的可用范围或联系平台维护者。'; break;
          case 'request_cap': platformNotice = '平台今天的授权卡片请求已达上限，本次没有发送卡片。自动跟随暂时暂停，稍后会再检查。'; break;
          case 'scope_not_enabled': {
            const rejected = requested.notEnabledScopes.join(' ');
            if (boundLarkPlatformPolicy(cfg) === 'prefer-bot-app') {
              const loc = localeForBot(appId);
              const delivered = await deliverLocalOwnerGroupFollowAuthorization({
                appId,
                ownerOpenId,
                origin,
                notice: `${t('auth_link.scope_fallback_notice', { scopes: rejected }, loc)}\n${t('owner_group_follow.auth_notice', undefined, loc)}`,
                isCurrent: localCardCurrent,
                beforeWrite: beforeLocalCardWrite,
              });
              if (delivered === 'cancelled') return false;
              if (delivered === 'unknown') return true;
              if (delivered === 'delivered') {
                logger.info(`[owner-group-follow:${appId}] using bot-app OAuth after platform rejected scopes: ${rejected}`);
                return true;
              }
            }
            const key = boundLarkPlatformPolicy(cfg) === 'platform-only'
              ? 'provider_auth.platform_scope_required' : 'provider_auth.platform_scope_not_enabled';
            platformNotice = t(key, { scopes: rejected }, localeForBot(appId));
            break;
          }
          case 'unavailable': platformNotice = '平台暂时不可用，本次没有发送授权卡片。自动跟随暂时暂停，稍后会再检查。'; break;
        }
      }
      const content = platformNotice ?? (issue?.pendingApproval && chatId
        ? `自动跟随已向这个群提交机器人入群申请：\n${chatAppLink(chatId, normalizeBrand(cfg.brand))}\n需要群管理员审批。审批通过后会继续跟踪，不会重复申请。`
        : issue?.authorizationSource === 'platform'
        ? `自动跟随暂时无法使用中心化平台的用户授权。${issue.guidance ?? '请稍后再检查或联系平台维护者。'}`
        : issue?.authorizationSource === 'bot' && issue.guidance
        ? issue.guidance
        : chatId
        ? `自动跟随未能把机器人加进这个群：\n${chatAppLink(chatId, normalizeBrand(cfg.brand))}\n请检查你是否有邀请权限，以及该群是否允许此机器人加入。自动重试已停止。`
        : '自动跟随新群已开启，但缺少可用的用户授权或群权限。请为本机器人授权 im:chat:read、im:chat.members:write_only 和 offline_access（也可使用已有 im:chat 授权），完成授权后后台会继续检查。首次成功检查只记录已有群。');
      if (!platformNotice && !chatId && issue?.authorizationSource !== 'platform'
        && !(issue?.authorizationSource === 'bot' && issue.guidance)) {
        const delivered = await deliverLocalOwnerGroupFollowAuthorization({
          appId,
          ownerOpenId,
          origin,
          notice: t('owner_group_follow.auth_notice', undefined, localeForBot(appId)),
          isCurrent: localCardCurrent,
          beforeWrite: beforeLocalCardWrite,
        });
        if (delivered === 'cancelled') return false;
        if (delivered === 'delivered' || delivered === 'unknown') return true;
      }
      try {
        await sendUserMessage(appId, ownerOpenId, content, 'text', undefined, undefined, {
          // The gate can queue or retry after this notify() was validated.
          // Recheck immediately before every provider write as well.
          beforeWrite,
        });
        return true;
      } catch (error) {
        if (error instanceof OwnerGroupFollowNotificationCancelled) return false;
        throw error;
      }
    },
    log: message => logger.warn(`[owner-group-follow:${appId}] ${message}`),
  });
  const tick = () => { void follower.tick().catch(() => logger.warn(`[owner-group-follow:${appId}] journal or configuration unavailable`)); };
  const runtimeEntry: OwnerGroupFollowRuntimeRegistryEntry = { wake: () => follower.wake() };
  ownerGroupFollowRuntimes.set(appId, runtimeEntry);
  // A cheap config check allows hot enable/disable; disabled bots make no API calls.
  const timer = setInterval(tick, 5_000);
  timer.unref?.();
  tick();
  return {
    stop() {
      stopped = true;
      clearInterval(timer);
      follower.stop();
      if (ownerGroupFollowRuntimes.get(appId) === runtimeEntry) ownerGroupFollowRuntimes.delete(appId);
    },
  };
}
