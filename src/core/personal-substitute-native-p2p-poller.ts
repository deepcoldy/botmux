import { dirname } from 'node:path';
import { getBot, type SubstituteTarget } from '../bot-registry.js';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { getJson, type PostJsonResult } from '../platform/platform-http.js';
import { larkHosts, normalizeBrand } from '../im/lark/lark-runtime-hosts.js';
import {
  checkUserTokenScopes,
  resolveUserTokenWithScopes,
  type UserTokenScopeCheckResult,
} from '../utils/user-token.js';
import { privateBotP2pSubstituteScopes } from '../utils/lark-scope-catalog.js';
import { larkScopeSatisfies } from '../utils/lark-scope-match.js';
import {
  nativeRoutingText,
  parseNativeInboundMentions,
} from './personal-substitute-native-mentions.js';
import { isPersonalSubstituteOwnerOutboundEcho } from '../services/personal-substitute-state-store.js';
import { PersonalSubstituteNativeP2pStore } from '../services/personal-substitute-native-p2p-store.js';
import {
  hasNativeP2pAdmission,
  hasNativeP2pSettlement,
  recordNativeP2pSettlement,
} from '../services/session-store.js';
import type { OwnerBotUserBot } from './owner-bot-user-send.js';
import { evaluateNativeOwnerSendGate } from './native-owner-send-policy.js';
import type { EffectiveSubstituteMode } from './personal-substitute-runtime.js';
import {
  personalSubstituteNativeP2pActive,
  personalSubstituteNativeP2pOwner,
  personalSubstituteNativeP2pOwnerTransport,
} from './personal-substitute-config.js';
import type {
  ImUserBridgeInboundIdentity,
  ImUserBridgeInboundMessage,
} from './plugins/im-user-bridge/protocol.js';

const DEFAULT_MIN_INTERVAL_MS = 1_000;
const DEFAULT_MAX_INTERVAL_MS = 15_000;
const DEFAULT_MAX_ERROR_BACKOFF_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_RECONCILE_INTERVAL_MS = 1_000;
const MAX_DISCOVERY_PAGES = 2;
const MAX_CHATS_PER_ITERATION = 20;
const MAX_MESSAGE_PAGES_PER_CHAT = 2;
const MESSAGE_PAGE_SIZE = 50;
const CHAT_PAGE_SIZE = 50;
const REQUEST_MAX_ATTEMPTS = 3;
const REQUEST_RETRY_BASE_MS = 200;
const RESPONSE_MAX_BYTES = 2 * 1024 * 1024;
const AUTH_ERROR_CODES = new Set([401, 403, 99991672, 99991677, 99991679, 230027]);
const RATE_LIMIT_ERROR_CODES = new Set([99991400]);
const TRANSIENT_NETWORK_CODES = new Set([
  'EAI_AGAIN', 'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTDOWN', 'EHOSTUNREACH',
  'ENETDOWN', 'ENETRESET', 'ENETUNREACH', 'EPIPE', 'ERR_SOCKET_CLOSED', 'ETIMEDOUT',
]);

interface ActiveNativeP2pConfig {
  mode: Extract<EffectiveSubstituteMode, { personalSubstitute: object }>;
  owner: SubstituteTarget & { openId: string };
  epoch: number;
}

interface NativeP2pChat {
  chatId: string;
  chatName?: string;
  isExternal: boolean;
  peerType?: 'user';
  peerOpenId?: string;
}

export interface PersonalSubstituteNativeP2pDeliveryContext {
  nativeP2p: true;
  self: ImUserBridgeInboundIdentity;
  ownerOutboundEcho: boolean;
  unsupported?: true;
}

export interface PersonalSubstituteNativeP2pPollerOptions {
  larkAppId: string;
  readMode(): EffectiveSubstituteMode | undefined;
  bot?(): OwnerBotUserBot;
  deliver(
    message: ImUserBridgeInboundMessage,
    context: PersonalSubstituteNativeP2pDeliveryContext,
  ): Promise<void>;
  /** Exact durable Session admission proof. Errors must stop replay fail-closed. */
  hasPersistedAdmission?(chatId: string, messageId: string): boolean;
  /** Conclusive outcomes that never created a Session admission. */
  hasPersistedSettlement?(chatId: string, messageId: string): boolean;
  recordPersistedSettlement?(chatId: string, messageId: string): void;
  store?: PersonalSubstituteNativeP2pStore;
  checkScopes?: typeof checkUserTokenScopes;
  resolveToken?: typeof resolveUserTokenWithScopes;
  get?: typeof getJson;
  now?: () => number;
  random?: () => number;
  sleep?(ms: number, signal: AbortSignal): Promise<boolean>;
  minIntervalMs?: number;
  maxIntervalMs?: number;
  maxErrorBackoffMs?: number;
  requestTimeoutMs?: number;
  reconcileIntervalMs?: number;
  log?: Pick<typeof logger, 'info' | 'warn' | 'error'>;
}

class NativeP2pAuthStopped extends Error {}
class NativeP2pChatFailure extends Error {}
class NativeP2pRetryable extends Error {
  constructor(readonly kind: 'rate_limited' | 'provider' | 'network' | 'invalid_response') {
    super(`native_p2p_${kind}`);
  }
}
class NativeP2pInvalidContinuation extends Error {
  constructor(readonly pageToken: string) { super('native_p2p_invalid_continuation'); }
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    const timer = setTimeout(() => { cleanup(); resolve(true); }, ms);
    timer.unref?.();
    const onAbort = () => { clearTimeout(timer); cleanup(); resolve(false); };
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function transientNetworkError(value: unknown): boolean {
  const visited = new Set<unknown>();
  let current = value;
  for (let depth = 0; depth < 4 && current && !visited.has(current); depth += 1) {
    visited.add(current);
    const raw = record(current);
    const code = nonEmptyString(raw?.code)?.toUpperCase();
    if (code && TRANSIENT_NETWORK_CODES.has(code)) return true;
    const message = current instanceof Error ? current.message : nonEmptyString(raw?.message) ?? '';
    if (/socket hang up|socket (?:closed|disconnect)|connection (?:reset|closed)|timeout|timed?\s*out|连接超时/iu.test(message)) {
      return true;
    }
    current = raw?.cause;
  }
  return false;
}

function nativeP2pChatConflict(error: unknown): boolean {
  return error instanceof Error && (error.message === 'native_p2p_admission_chat_mismatch'
    || error.message === 'native_p2p_settlement_chat_mismatch');
}

function boundedInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(min, Math.min(max, Math.floor(value)))
    : fallback;
}

function credentialKey(result: UserTokenScopeCheckResult): string {
  return JSON.stringify([
    result.state,
    [...result.grantedScopes].sort(),
    [...result.missingScopes].sort(),
    result.expiresAt ?? '',
    result.refreshExpiresAt ?? '',
  ]);
}

function activeConfig(mode: EffectiveSubstituteMode | undefined, larkAppId: string): ActiveNativeP2pConfig | undefined {
  if (!mode?.personalSubstitute || mode.personalSubstitute.targetBotAppId !== larkAppId
      || !personalSubstituteNativeP2pActive(mode.personalSubstitute)) {
    return undefined;
  }
  const owner = personalSubstituteNativeP2pOwner({ targets: mode.targets });
  return owner?.openId ? {
    mode,
    owner: { ...owner, openId: owner.openId },
    epoch: mode.personalSubstitute.nativeP2pEpoch ?? 0,
  } : undefined;
}

function senderIdentity(raw: Record<string, unknown>): {
  openId?: string;
  userId?: string;
  unionId?: string;
  name?: string;
  senderType: string;
} | undefined {
  const sender = record(raw.sender);
  if (!sender) return undefined;
  const nested = record(sender.sender_id);
  const nestedIds = {
    openId: nonEmptyString(nested?.open_id),
    userId: nonEmptyString(nested?.user_id),
    unionId: nonEmptyString(nested?.union_id),
  };
  const restId = nonEmptyString(sender.id);
  const restIdType = nonEmptyString(sender.id_type);
  const restKey = restIdType === 'open_id' ? 'openId'
    : restIdType === 'user_id' ? 'userId'
      : restIdType === 'union_id' ? 'unionId' : undefined;
  const appIds = [
    nonEmptyString(nested?.app_id),
    nonEmptyString(nested?.appId),
    nonEmptyString(sender.app_id),
    nonEmptyString(sender.appId),
    ...(restIdType === 'app_id' && restId ? [restId] : []),
  ].filter((value): value is string => !!value);
  // Any explicit app identity/type is not a human sender. The id field may be
  // absent while id_type still declares the app namespace.
  if (appIds.length > 0 || restIdType === 'app_id') return undefined;
  // A REST id without a recognized namespace, or a contradictory WS/REST pair,
  // is never promoted to owner/guest authority.
  if (restId && (!restIdType || (restIdType !== 'app_id' && !restKey))) return undefined;
  if (restId && restKey && nestedIds[restKey] && nestedIds[restKey] !== restId) return undefined;
  return {
    ...(nestedIds.openId ?? (restKey === 'openId' ? restId : undefined)
      ? { openId: nestedIds.openId ?? restId } : {}),
    ...(nestedIds.userId ?? (restKey === 'userId' ? restId : undefined)
      ? { userId: nestedIds.userId ?? restId } : {}),
    ...(nestedIds.unionId ?? (restKey === 'unionId' ? restId : undefined)
      ? { unionId: nestedIds.unionId ?? restId } : {}),
    ...(nonEmptyString(sender.sender_name) ? { name: nonEmptyString(sender.sender_name) } : {}),
    senderType: nonEmptyString(sender.sender_type) ?? 'unknown',
  };
}

function ownerIsSender(owner: ActiveNativeP2pConfig['owner'], sender: ReturnType<typeof senderIdentity>): boolean {
  return !!sender && sender.senderType === 'user' && !!(
    (sender.openId && sender.openId === owner.openId)
    || (sender.userId && sender.userId === owner.userId)
    || (sender.unionId && sender.unionId === owner.unionId)
  );
}

/** One selected private Bot owns one sequential, direct-OpenAPI P2P loop. No
 * platform callback, bridge plugin or central polling endpoint participates. */
export class PersonalSubstituteNativeP2pPoller {
  private readonly store: PersonalSubstituteNativeP2pStore;
  private readonly log: Pick<typeof logger, 'info' | 'warn' | 'error'>;
  private readonly delay: (ms: number, signal: AbortSignal) => Promise<boolean>;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly minIntervalMs: number;
  private readonly maxIntervalMs: number;
  private readonly maxErrorBackoffMs: number;
  private readonly requestTimeoutMs: number;
  private readonly reconcileIntervalMs: number;
  private desiredRunning = false;
  private stopController?: AbortController;
  private iterationController?: AbortController;
  private running?: Promise<void>;
  private reconcileTimer?: ReturnType<typeof setInterval>;
  /** Last readable configuration. A read failure suspends work without resetting its order. */
  private configKey?: string;
  private generation = 0;
  private active?: ActiveNativeP2pConfig;
  private blockedCredentialKey?: string;
  private previousActiveRanks = new Map<string, number>();
  private deferredChatIds = new Set<string>();
  private stableCursorChatId?: string;
  private activeReadOwed = false;
  private supplementalFailureLogged = false;
  private roundBackoff?: AbortController;
  private roundFailures = 0;
  private retryOwnerKey?: string;
  private readonly chatRetries = new Map<string, { count: number; retryAt: number }>();

  constructor(private readonly options: PersonalSubstituteNativeP2pPollerOptions) {
    this.store = options.store ?? new PersonalSubstituteNativeP2pStore(config.session.dataDir);
    this.log = options.log ?? logger;
    this.delay = options.sleep ?? abortableDelay;
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? (() => Math.random());
    this.minIntervalMs = boundedInteger(options.minIntervalMs, DEFAULT_MIN_INTERVAL_MS, 10, 60_000);
    this.maxIntervalMs = Math.max(this.minIntervalMs,
      boundedInteger(options.maxIntervalMs, DEFAULT_MAX_INTERVAL_MS, this.minIntervalMs, 300_000));
    this.maxErrorBackoffMs = Math.max(this.minIntervalMs,
      boundedInteger(options.maxErrorBackoffMs, DEFAULT_MAX_ERROR_BACKOFF_MS, this.minIntervalMs, 600_000));
    this.requestTimeoutMs = boundedInteger(options.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, 100, 60_000);
    this.reconcileIntervalMs = boundedInteger(
      options.reconcileIntervalMs, DEFAULT_RECONCILE_INTERVAL_MS, 10, 60_000,
    );
  }

  start(): void {
    if (this.desiredRunning && this.running) return;
    this.desiredRunning = true;
    this.reconcile();
    const controller = new AbortController();
    this.stopController = controller;
    const timer = setInterval(() => this.reconcile(), this.reconcileIntervalMs);
    timer.unref?.();
    this.reconcileTimer = timer;
    const running = this.run(controller.signal).finally(() => {
      clearInterval(timer);
      if (this.reconcileTimer === timer) this.reconcileTimer = undefined;
      if (this.stopController === controller) this.stopController = undefined;
      if (this.running === running) this.running = undefined;
    });
    this.running = running;
  }

  async stop(): Promise<void> {
    this.desiredRunning = false;
    this.stopController?.abort();
    this.iterationController?.abort();
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    this.reconcileTimer = undefined;
    await this.running;
  }

  reconcile(): void {
    let next: ActiveNativeP2pConfig | undefined;
    let key = '';
    try {
      const botConfig = this.bot();
      if (evaluateNativeOwnerSendGate(botConfig, 'personal_substitute_private_bot').allowed) {
        next = activeConfig(this.options.readMode(), this.options.larkAppId);
        if (next) key = JSON.stringify([next.mode.personalSubstitute, next.mode.targets, botConfig.nativeOwnerSendEnabled ?? null]);
      }
    } catch (error) {
      // Unknown authority stops in-flight work but is never a destructive reset.
      if (this.active) {
        this.active = undefined;
        this.generation += 1;
        this.iterationController?.abort();
      }
      this.log.warn(`[personal-substitute-native-p2p:${this.options.larkAppId}] config read failed; polling stopped error=${error instanceof Error ? error.name : 'unknown'}`);
      return;
    }
    if (key === this.configKey) {
      this.active ??= next;
      return;
    }
    const previous = this.active;
    this.configKey = key;
    this.active = next;
    this.generation += 1;
    this.previousActiveRanks.clear();
    this.deferredChatIds.clear();
    this.activeReadOwed = false;
    this.stableCursorChatId = undefined;
    this.supplementalFailureLogged = false;
    this.iterationController?.abort();
    // Keep backoff through a config read failure, but never across owner epochs.
    const retryOwnerKey = next && JSON.stringify([next.owner.openId, next.epoch]);
    if (retryOwnerKey !== this.retryOwnerKey) {
      this.retryOwnerKey = retryOwnerKey;
      this.roundBackoff?.abort();
      this.roundFailures = 0;
      this.chatRetries.clear();
    }
    // A confirmed disabled state or an owner switch starts a fresh generation.
    // Epoch checks in ensureOwner additionally cover edits made while stopped.
    if (!next || (previous && previous.owner.openId !== next.owner.openId)) {
      try { this.store.resetBot(this.options.larkAppId); }
      catch { this.log.warn(`[personal-substitute-native-p2p:${this.options.larkAppId}] failed to reset inactive cursors`); }
    }
  }

  private bot(): OwnerBotUserBot {
    return this.options.bot?.() ?? getBot(this.options.larkAppId).config;
  }

  private requiredScopes(active: ActiveNativeP2pConfig): readonly string[] {
    return privateBotP2pSubstituteScopes(
      personalSubstituteNativeP2pOwnerTransport(active.mode.personalSubstitute),
    );
  }

  private scopeStatus(
    bot: OwnerBotUserBot,
    active: ActiveNativeP2pConfig,
  ): UserTokenScopeCheckResult {
    return (this.options.checkScopes ?? checkUserTokenScopes)(
      bot.larkAppId, normalizeBrand(bot.brand), active.owner.openId, this.requiredScopes(active),
    );
  }

  private async authorize(
    active: ActiveNativeP2pConfig,
    signal: AbortSignal,
  ): Promise<{ token: string; credentialKey: string } | undefined> {
    const bot = this.bot();
    const ownerGateEntry = personalSubstituteNativeP2pOwnerTransport(active?.mode?.personalSubstitute) === 'platform'
      ? 'personal_substitute_platform'
      : 'personal_substitute_private_bot';
    if (!evaluateNativeOwnerSendGate(bot, ownerGateEntry).allowed) {
      return undefined;
    }
    const requiredScopes = this.requiredScopes(active);
    const checked = this.scopeStatus(bot, active);
    const key = credentialKey(checked);
    if (this.blockedCredentialKey && this.blockedCredentialKey !== key) this.blockedCredentialKey = undefined;
    if (checked.state !== 'ready') {
      if (this.blockedCredentialKey !== key) {
        this.log.warn(`[personal-substitute-native-p2p:${this.options.larkAppId}] authorization required state=${checked.state} missing=${checked.missingScopes.join(',')}`);
      }
      this.blockedCredentialKey = key;
      return undefined;
    }
    if (this.blockedCredentialKey === key) return undefined;
    let snapshot;
    try {
      snapshot = await (this.options.resolveToken ?? resolveUserTokenWithScopes)(
        bot.larkAppId, bot.larkAppSecret, normalizeBrand(bot.brand), active.owner.openId,
        signal, bot.openApiBaseUrl, bot.clientAssertion,
      );
    } catch (error) {
      if (signal.aborted) throw error;
      throw new NativeP2pRetryable('network');
    }
    if (signal.aborted) return undefined;
    const granted = snapshot?.scopes ?? [];
    if (!snapshot?.accessToken || !requiredScopes.every(scope =>
      granted.some(candidate => larkScopeSatisfies(scope, candidate)))) {
      this.blockedCredentialKey = key;
      this.log.warn(`[personal-substitute-native-p2p:${this.options.larkAppId}] resolved token is unavailable or narrower than the required grant`);
      return undefined;
    }
    return { token: snapshot.accessToken, credentialKey: key };
  }

  private async request(
    auth: { token: string; credentialKey: string },
    path: string,
    params: URLSearchParams,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const bot = this.bot();
    const origin = larkHosts(normalizeBrand(bot.brand), bot.openApiBaseUrl).openApi;
    let response: PostJsonResult | undefined;
    for (let attempt = 0; attempt < REQUEST_MAX_ATTEMPTS; attempt += 1) {
      try {
        response = await (this.options.get ?? getJson)(`${origin}${path}?${params}`, {
          headers: { authorization: `Bearer ${auth.token}` },
          timeoutMs: this.requestTimeoutMs,
          // Reuse the normal pool first. Only a failed transport attempt needs a
          // fresh connection; forcing Connection: close on every GET amplifies
          // cold-connect resets without making the request more correct.
          freshConnection: attempt > 0,
          maxResponseBytes: RESPONSE_MAX_BYTES,
          signal,
        });
        break;
      } catch (error) {
        if (signal.aborted) throw error;
        if (!transientNetworkError(error) || attempt === REQUEST_MAX_ATTEMPTS - 1) {
          throw new NativeP2pRetryable('network');
        }
        await this.delay(REQUEST_RETRY_BASE_MS * 3 ** attempt, signal);
        if (signal.aborted) throw new Error('native_p2p_iteration_aborted');
      }
    }
    if (!response) throw new NativeP2pRetryable('network');
    if (signal.aborted) throw new Error('native_p2p_iteration_aborted');
    const body = record(response.json);
    const providerCode = typeof body?.code === 'number' ? body.code : Number(body?.code);
    if (response.status === 401 || response.status === 403 || AUTH_ERROR_CODES.has(providerCode)) {
      this.blockedCredentialKey = auth.credentialKey;
      throw new NativeP2pAuthStopped();
    }
    if (response.status === 429 || RATE_LIMIT_ERROR_CODES.has(providerCode)) {
      throw new NativeP2pRetryable('rate_limited');
    }
    if (response.status >= 500) {
      if (path.endsWith('/messages')) throw new NativeP2pChatFailure();
      throw new NativeP2pRetryable('provider');
    }
    if (response.status < 200 || response.status >= 300 || body?.code !== 0 || !record(body.data)) {
      const pageToken = params.get('page_token');
      if (pageToken) throw new NativeP2pInvalidContinuation(pageToken);
      if (path.endsWith('/messages') && response.status >= 400 && response.status < 500) {
        throw new NativeP2pChatFailure();
      }
      throw new NativeP2pRetryable('invalid_response');
    }
    return record(body.data)!;
  }

  /** Read only the active-first window. Page two is an optional supplement when
   * bots crowd humans out of page one; no discovery token survives the round. */
  private async discoverChats(
    active: ActiveNativeP2pConfig,
    auth: { token: string; credentialKey: string },
    roundStartedAtMs: number,
    signal: AbortSignal,
  ): Promise<{ firstPage: NativeP2pChat[]; supplemental: NativeP2pChat[] }> {
    const firstPage: NativeP2pChat[] = [];
    const supplemental: NativeP2pChat[] = [];
    const seenChatIds = new Set<string>();
    const visitedPageTokens = new Set<string>();
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_DISCOVERY_PAGES; page += 1) {
      const params = new URLSearchParams({
        types: 'p2p',
        user_id_type: 'open_id',
        sort_type: 'ByActiveTimeDesc',
        page_size: String(CHAT_PAGE_SIZE),
        ...(pageToken ? { page_token: pageToken } : {}),
      });
      let chats: NativeP2pChat[] = [];
      let next: string | undefined;
      try {
        const data = await this.request(auth, '/open-apis/im/v1/chats', params, signal);
        if (!Array.isArray(data.items)) throw new NativeP2pRetryable('invalid_response');
        for (const raw of data.items) {
          const item = record(raw);
          const chatId = nonEmptyString(item?.chat_id);
          // Bot-to-Bot DMs cannot originate a human substitute turn. Missing
          // target types remain eligible for compatibility with older providers.
          if (item?.p2p_target_type === 'bot') continue;
          // Never infer P2P from an id or from a missing discriminator. A group
          // row returned by a stale/proxied provider is deliberately ignored.
          if (!item || item.chat_mode !== 'p2p' || !chatId?.startsWith('oc_')
              || typeof item.external !== 'boolean' || seenChatIds.has(chatId)) continue;
          seenChatIds.add(chatId);
          const peer = item.p2p_target_id;
          chats.push({
            chatId,
            isExternal: item.external,
            ...(item.p2p_target_type === 'user' && typeof peer === 'string' && /^ou_[\w-]{1,125}$/.test(peer)
              ? { peerType: 'user' as const, peerOpenId: peer } : {}),
            ...(nonEmptyString(item.name) ? { chatName: nonEmptyString(item.name) } : {}),
          });
        }
        next = data.has_more === true ? nonEmptyString(data.page_token) : undefined;
        if (data.has_more === true && (!next || next === pageToken || visitedPageTokens.has(next))) {
          throw new NativeP2pRetryable('invalid_response');
        }
      } catch (error) {
        const failure = error instanceof NativeP2pInvalidContinuation
          ? new NativeP2pRetryable('invalid_response') : error;
        const mustStop = signal.aborted || failure instanceof NativeP2pAuthStopped
          || (failure instanceof NativeP2pRetryable && failure.kind === 'rate_limited');
        if (page === 0 || mustStop) throw failure;
        // Page two is only an optimization. Its failure must not hold back the
        // already valid first page for another whole polling backoff window.
        if (!this.supplementalFailureLogged) {
          this.log.warn(`[personal-substitute-native-p2p:${this.options.larkAppId}] supplemental discovery failed; continuing with first page`);
          this.supplementalFailureLogged = true;
        }
        break;
      }
      this.store.registerDiscoveredChats({
        larkAppId: this.options.larkAppId,
        ownerOpenId: active.owner.openId,
        chats,
        discoveredAtMs: roundStartedAtMs,
        pinnedChatIds: [...firstPage, ...supplemental].map(chat => chat.chatId),
      });
      if (page === 0) firstPage.push(...chats);
      else supplemental.push(...chats);
      if (!next || page > 0 || firstPage.length >= MAX_CHATS_PER_ITERATION) break;
      // Page two is never a continuation for the next round.
      visitedPageTokens.add(next);
      pageToken = next;
    }
    return { firstPage, supplemental };
  }

  private inboundMessage(
    active: ActiveNativeP2pConfig,
    chat: NativeP2pChat,
    raw: Record<string, unknown>,
  ): { message: ImUserBridgeInboundMessage; ownerOutboundEcho: boolean; createdAtMs: number; messageId: string } | undefined {
    const messageId = nonEmptyString(raw.message_id);
    const createdAtMs = Number(raw.create_time);
    const body = record(raw.body);
    const content = body?.content;
    if (!messageId?.startsWith('om_') || !Number.isSafeInteger(createdAtMs) || createdAtMs < 0
        || typeof content !== 'string') return undefined;
    const sender = senderIdentity(raw) ?? { senderType: 'unknown' };
    const messageType = nonEmptyString(raw.msg_type) ?? nonEmptyString(raw.message_type) ?? '';
    const rawMentions = Array.isArray(raw.mentions) ? raw.mentions : [];
    const mentions = parseNativeInboundMentions(raw.mentions, content, messageType);
    const projection = {
      message_id: messageId,
      chat_id: chat.chatId,
      chat_type: 'p2p',
      message_type: messageType,
      msg_type: messageType,
      content,
      create_time: String(createdAtMs),
      mentions: rawMentions,
    };
    const text = nativeRoutingText(messageType, content, projection, mentions);
    const self = ownerIsSender(active.owner, sender);
    const peerOpenId = chat.peerType === 'user' ? chat.peerOpenId : undefined;
    const isOwnerSelfChat = !chat.isExternal && peerOpenId === active.owner.openId
      && sender.openId === active.owner.openId && self;
    const ownerOutboundEcho = self && isPersonalSubstituteOwnerOutboundEcho(
      this.options.larkAppId,
      {
        message_type: messageType,
        chat_id: chat.chatId,
        content,
        create_time: String(createdAtMs),
        mentions: rawMentions as never[],
      },
      {
        sender_type: sender.senderType,
        sender_id: {
          ...(sender.openId ? { open_id: sender.openId } : {}),
          ...(sender.unionId ? { union_id: sender.unionId } : {}),
        },
      },
    );
    return {
      messageId,
      createdAtMs,
      ownerOutboundEcho,
      message: {
        eventId: `native-p2p:${messageId}`,
        providerMessageId: messageId,
        openMessageId: messageId,
        chatId: chat.chatId,
        providerChatId: chat.chatId,
        openChatId: chat.chatId,
        chatType: 'p2p',
        chatMode: 'direct',
        ...(chat.chatName ? { chatName: chat.chatName } : {}),
        isExternal: chat.isExternal,
        ...(peerOpenId ? {
          p2pPeer: { chatId: chat.chatId, peerOpenId, isOwnerSelfChat, isExternal: chat.isExternal },
          ...(isOwnerSelfChat ? { ownerSelfChat: { chatId: chat.chatId, peerOpenId } } : {}),
        } : {}),
        ...(nonEmptyString(raw.root_id) ? { rootMessageId: nonEmptyString(raw.root_id) } : {}),
        ...(nonEmptyString(raw.parent_id) ? { parentMessageId: nonEmptyString(raw.parent_id) } : {}),
        ...(nonEmptyString(raw.thread_id) ? { threadId: nonEmptyString(raw.thread_id) } : {}),
        ...(nonEmptyString(raw.upper_message_id) ? { forwarded: true } : {}),
        sender: { ...sender, isSelf: self },
        mentions,
        text,
        hasAttachments: (messageType !== 'text' && messageType !== 'post')
          || /["']tag["']\s*:\s*["'](?:img|file|media)["']/.test(content),
        createdAtMs,
      },
    };
  }

  private persistedOutcome(chatId: string, messageId: string): boolean {
    const dataDir = dirname(this.store.filename);
    const admitted = (this.options.hasPersistedAdmission ?? ((chat, message) =>
      hasNativeP2pAdmission(this.options.larkAppId, chat, message, dataDir)))(chatId, messageId);
    if (admitted) return true;
    return (this.options.hasPersistedSettlement ?? ((chat, message) =>
      hasNativeP2pSettlement(this.options.larkAppId, chat, message, dataDir)))(chatId, messageId);
  }

  private recordSettlement(chatId: string, messageId: string): void {
    (this.options.recordPersistedSettlement ?? ((chat, message) =>
      recordNativeP2pSettlement(this.options.larkAppId, chat, message, dirname(this.store.filename))))(chatId, messageId);
  }

  private async readChat(
    active: ActiveNativeP2pConfig,
    auth: { token: string; credentialKey: string },
    chat: NativeP2pChat,
    signal: AbortSignal,
  ): Promise<number> {
    let cursor = this.store.cursor(this.options.larkAppId, active.owner.openId, chat.chatId);
    if (!cursor) throw new Error('native_p2p_chat_not_initialized');
    let activity = 0;
    let pageToken = cursor.continuation?.pageToken;
    // A page-token chain is one immutable query. Never recompute start_time as
    // messages settle, including after a daemon restart.
    const startTimeSec = cursor.continuation?.startTimeSec ?? Math.floor(cursor.watermarkMs / 1_000);
    const visited = new Set<string>();
    for (let page = 0; page < MAX_MESSAGE_PAGES_PER_CHAT; page += 1) {
      const params = new URLSearchParams({
        container_id_type: 'chat',
        container_id: chat.chatId,
        start_time: String(startTimeSec),
        sort_type: 'ByCreateTimeAsc',
        page_size: String(MESSAGE_PAGE_SIZE),
        with_sender_name: 'true',
        ...(pageToken ? { page_token: pageToken } : {}),
      });
      let data: Record<string, unknown>;
      try {
        data = await this.request(auth, '/open-apis/im/v1/messages', params, signal);
        if (!Array.isArray(data.items)) throw new NativeP2pChatFailure();
      } catch (error) {
        if (error instanceof NativeP2pInvalidContinuation) {
          this.store.clearChatContinuation(
            this.options.larkAppId, active.owner.openId, chat.chatId, error.pageToken,
          );
          return activity;
        }
        if (error instanceof NativeP2pRetryable && error.kind === 'invalid_response') {
          throw new NativeP2pChatFailure();
        }
        throw error;
      }
      for (const value of data.items) {
        if (signal.aborted) throw new Error('native_p2p_iteration_aborted');
        const raw = record(value);
        if (!raw || (nonEmptyString(raw.chat_id) && raw.chat_id !== chat.chatId) || raw.deleted === true) continue;
        const converted = this.inboundMessage(active, chat, raw);
        if (!converted || cursor!.settledMessageIds.has(converted.messageId)) continue;
        const alreadyPending = cursor!.pendingMessageIds.has(converted.messageId);
        // A pending message may be older than a later watermark in the same
        // interrupted page. Only that durable pending marker bypasses this filter.
        if (converted.createdAtMs < cursor!.watermarkMs && !alreadyPending) continue;
        // Durable admission/settlement is authoritative for every candidate,
        // not only a pending marker: capacity eviction may have removed that
        // marker and its settled ledger before an already-handled chat returns.
        if (this.persistedOutcome(chat.chatId, converted.messageId)) {
          this.store.settleMessage(
            this.options.larkAppId, active.owner.openId, chat.chatId,
            converted.messageId, converted.createdAtMs,
          );
        } else {
          this.store.claimMessage(
            this.options.larkAppId, active.owner.openId, chat.chatId, converted.messageId,
          );
          try {
            await this.options.deliver(converted.message, {
              nativeP2p: true,
              self: {
                openId: active.owner.openId,
                ...(active.owner.userId ? { userId: active.owner.userId } : {}),
                ...(active.owner.unionId ? { unionId: active.owner.unionId } : {}),
                ...(active.owner.name ? { name: active.owner.name } : {}),
              },
              ownerOutboundEcho: converted.ownerOutboundEcho,
              ...(converted.message.hasAttachments ? { unsupported: true as const } : {}),
            });
          } catch {
            // A post-admission cleanup failure is not a pre-ingress rejection.
            // The durable FIFO/opening write owns the turn; only heal the cursor.
            if (!this.persistedOutcome(chat.chatId, converted.messageId)) {
              throw new NativeP2pChatFailure();
            }
          }
          // Persist the conclusive outcome before healing the JSON cursor. A
          // crash between these writes leaves pending proof and replays only the
          // SQLite settlement check, never the business handler.
          this.recordSettlement(chat.chatId, converted.messageId);
          // Delivery may outlive stop(). Keep the durable result, but the JSON
          // cursor and page token can already belong to a replacement epoch.
          if (signal.aborted) return activity;
          this.store.settleMessage(
            this.options.larkAppId, active.owner.openId, chat.chatId,
            converted.messageId, converted.createdAtMs,
          );
        }
        cursor = this.store.cursor(this.options.larkAppId, active.owner.openId, chat.chatId);
        if (!cursor) throw new Error('native_p2p_chat_not_initialized');
        activity += 1;
      }
      const next = data.has_more === true ? nonEmptyString(data.page_token) : undefined;
      if (data.has_more === true && (!next || next === pageToken || visited.has(next))) {
        if (pageToken) {
          this.store.clearChatContinuation(
            this.options.larkAppId, active.owner.openId, chat.chatId, pageToken,
          );
          return activity;
        }
        throw new NativeP2pChatFailure();
      }
      this.store.commitPage({
        larkAppId: this.options.larkAppId,
        ownerOpenId: active.owner.openId,
        chatId: chat.chatId,
        ...(pageToken ? { requestPageToken: pageToken } : {}),
        ...(next ? { nextPageToken: next } : {}),
        startTimeSec,
      });
      cursor = this.store.cursor(this.options.larkAppId, active.owner.openId, chat.chatId);
      if (!cursor) throw new Error('native_p2p_chat_not_initialized');
      if (!next) break;
      visited.add(next);
      pageToken = next;
    }
    return activity;
  }

  private noteChatFailure(chatId: string): void {
    const previous = this.chatRetries.get(chatId);
    const count = (previous?.count ?? 0) + 1;
    const exponential = Math.min(this.maxErrorBackoffMs,
      this.minIntervalMs * 2 ** Math.min(count - 1, 10));
    const jitter = 0.5 + Math.min(1, Math.max(0, this.random())) * 0.5;
    const retryAt = this.now() + Math.max(1, Math.floor(exponential * jitter));
    this.chatRetries.set(chatId, { count, retryAt });
    if (count === 1 || count % 10 === 0) {
      this.log.warn(`[personal-substitute-native-p2p:${this.options.larkAppId}] isolated chat failure count=${count}`);
    }
  }

  private async iteration(active: ActiveNativeP2pConfig, signal: AbortSignal): Promise<number> {
    const roundStartedAtMs = this.now();
    const auth = await this.authorize(active, signal);
    if (!auth || signal.aborted) return 0;
    // Authorization precedes first baseline creation: enabling while still
    // unauthorized must not make the later first authorized round replay a gap.
    this.store.ensureOwner(this.options.larkAppId, active.owner.openId, active.epoch, this.now());
    const { firstPage, supplemental } = await this.discoverChats(active, auth, roundStartedAtMs, signal);
    if (signal.aborted) return 0;
    const activeWindow = [...firstPage, ...supplemental];
    const currentRanks = new Map(activeWindow.map((chat, rank) => [chat.chatId, rank]));
    const interrupted = this.store.listInterruptedChats(this.options.larkAppId, active.owner.openId);
    const interruptedIds = new Set(interrupted.map(chat => chat.chatId));
    const candidatesById = new Map(activeWindow.map(chat => [chat.chatId, chat]));
    for (const chat of interrupted) {
      if (!candidatesById.has(chat.chatId)) candidatesById.set(chat.chatId, chat);
    }
    // A single FIFO spans interrupted and active work. Anything eligible but cut
    // by the cap keeps its age ahead of fresh discoveries in the next round.
    // Falling out of both the active window and interrupted store drops the id.
    const deferred = [...this.deferredChatIds].flatMap(chatId => {
      const chat = candidatesById.get(chatId);
      return chat ? [chat] : [];
    });
    const deferredIds = new Set(deferred.map(chat => chat.chatId));
    const promoted = activeWindow.filter(chat => {
      if (deferredIds.has(chat.chatId) || interruptedIds.has(chat.chatId)) return false;
      const previous = this.previousActiveRanks.get(chat.chatId);
      return previous === undefined || currentRanks.get(chat.chatId)! < previous;
    });
    const promotedIds = new Set(promoted.map(chat => chat.chatId));
    const stable = activeWindow.filter(chat =>
      !deferredIds.has(chat.chatId) && !promotedIds.has(chat.chatId) && !interruptedIds.has(chat.chatId));
    const stableIds = new Set(stable.map(chat => chat.chatId));
    const stableIndex = this.stableCursorChatId
      ? stable.findIndex(chat => chat.chatId === this.stableCursorChatId) : -1;
    const stableOrdered = stableIndex >= 0
      ? [...stable.slice(stableIndex + 1), ...stable.slice(0, stableIndex + 1)] : stable;
    const inBackoff = (chatId: string): boolean => {
      const retry = this.chatRetries.get(chatId);
      return !!retry && retry.retryAt > this.now();
    };
    // Keep one discovery slot available whenever a non-interrupted active chat
    // is ready. Continuation/pending work can use every remaining slot, but can
    // never phase-lock an intermittently visible active chat out of every round.
    const hasReadyActiveCandidate = activeWindow.some(chat =>
      !interruptedIds.has(chat.chatId) && !inBackoff(chat.chatId));
    const selected: NativeP2pChat[] = [];
    // Reserve candidates in FIFO order. Selection is not a read: an earlier
    // global failure (e.g. HTTP 429) can end the round before their turn.
    const nextDeferred = new Set<string>();
    let selectedInterrupted = 0;
    for (const chat of [...deferred, ...interrupted, ...promoted, ...stableOrdered]) {
      if (nextDeferred.has(chat.chatId)) continue;
      nextDeferred.add(chat.chatId);
      if (inBackoff(chat.chatId)) continue;
      const interruptedLaneFull = hasReadyActiveCandidate && interruptedIds.has(chat.chatId)
        && selectedInterrupted >= MAX_CHATS_PER_ITERATION - 1;
      if (selected.length >= MAX_CHATS_PER_ITERATION || interruptedLaneFull) continue;
      selected.push(chat);
      if (interruptedIds.has(chat.chatId)) selectedInterrupted += 1;
    }
    this.deferredChatIds = nextDeferred;
    // A global retry can end the round before the reserved active slot is read.
    // Preserve that turn even if the next discovery page has no active chats.
    if (this.activeReadOwed) {
      const activeIndex = selected.findIndex(chat => !interruptedIds.has(chat.chatId));
      if (activeIndex > 0) selected.unshift(...selected.splice(activeIndex, 1));
    }
    if (activeWindow.length === 0) this.stableCursorChatId = undefined;
    this.previousActiveRanks = currentRanks;
    if (selected.length === 0) return 0;
    let activity = 0;
    for (const chat of selected) {
      if (signal.aborted) break;
      nextDeferred.delete(chat.chatId);
      if (!interruptedIds.has(chat.chatId)) this.activeReadOwed = false;
      if (stableIds.has(chat.chatId)) this.stableCursorChatId = chat.chatId;
      try {
        activity += await this.readChat(active, auth, chat, signal);
        if (!signal.aborted) this.chatRetries.delete(chat.chatId);
      } catch (error) {
        if (signal.aborted) throw error;
        if (interruptedIds.has(chat.chatId) && error instanceof NativeP2pRetryable) {
          this.activeReadOwed = true;
        }
        if (error instanceof NativeP2pChatFailure || nativeP2pChatConflict(error)) {
          // A deterministic id conflict is isolated to this chat. Uncertain
          // SQLite busy/corruption errors still abort the whole round fail-closed.
          this.noteChatFailure(chat.chatId);
          continue;
        }
        throw error;
      }
    }
    return activity;
  }

  private async run(stopSignal: AbortSignal): Promise<void> {
    this.roundFailures = 0;
    let idleIntervalMs = this.minIntervalMs;
    while (!stopSignal.aborted) {
      this.reconcile();
      const active = this.active;
      if (!active) {
        await this.delay(this.minIntervalMs, stopSignal);
        continue;
      }
      const generation = this.generation;
      const iteration = new AbortController();
      this.iterationController = iteration;
      const onStop = () => iteration.abort();
      stopSignal.addEventListener('abort', onStop, { once: true });
      try {
        const activity = await this.iteration(active, iteration.signal);
        if (iteration.signal.aborted || stopSignal.aborted || generation !== this.generation) continue;
        this.roundFailures = 0;
        idleIntervalMs = activity > 0
          ? this.minIntervalMs
          : Math.min(this.maxIntervalMs, idleIntervalMs * 2);
        await this.delay(idleIntervalMs, iteration.signal);
      } catch (error) {
        if (iteration.signal.aborted || stopSignal.aborted || generation !== this.generation) continue;
        if (error instanceof NativeP2pAuthStopped) {
          this.log.warn(`[personal-substitute-native-p2p:${this.options.larkAppId}] provider revoked or rejected authorization; polling is stopped until reauthorization`);
          continue;
        }
        const failures = ++this.roundFailures;
        const exponential = Math.min(this.maxErrorBackoffMs,
          this.minIntervalMs * 2 ** Math.min(failures - 1, 10));
        const jitter = 0.5 + Math.min(1, Math.max(0, this.random())) * 0.5;
        const waitMs = Math.max(1, Math.floor(exponential * jitter));
        this.log.warn(`[personal-substitute-native-p2p:${this.options.larkAppId}] polling retry=${failures} kind=${error instanceof NativeP2pRetryable ? error.kind : 'state'}`);
        // The request is over. A read failure must cancel in-flight work,
        // but only stop or a confirmed owner/epoch change cancels this wait.
        this.iterationController = undefined;
        this.roundBackoff = iteration;
        await this.delay(waitMs, iteration.signal);
      } finally {
        stopSignal.removeEventListener('abort', onStop);
        if (this.iterationController === iteration) this.iterationController = undefined;
        if (this.roundBackoff === iteration) this.roundBackoff = undefined;
      }
    }
  }
}
