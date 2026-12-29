import { getBot, type SubstituteTarget } from '../bot-registry.js';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { getJson } from '../platform/platform-http.js';
import { larkHosts, normalizeBrand } from '../im/lark/lark-runtime-hosts.js';
import {
  checkUserTokenScopes,
  resolveUserTokenWithScopes,
  type UserTokenScopeCheckResult,
} from '../utils/user-token.js';
import { privateBotP2pSubstituteScopes } from '../utils/lark-scope-catalog.js';
import { larkScopeSatisfies } from '../utils/lark-scope-match.js';
import { extractMessageTextForRouting } from '../im/lark/message-parser.js';
import { isPersonalSubstituteOwnerOutboundEcho } from '../services/personal-substitute-state-store.js';
import { PersonalSubstituteNativeP2pStore } from '../services/personal-substitute-native-p2p-store.js';
import { hasNativeP2pAdmission } from '../services/session-store.js';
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
const MAX_CHATS_PER_ITERATION = 16;
const MAX_MESSAGE_PAGES_PER_CHAT = 2;
const MESSAGE_PAGE_SIZE = 50;
const CHAT_PAGE_SIZE = 100;
const RESPONSE_MAX_BYTES = 2 * 1024 * 1024;
const AUTH_ERROR_CODES = new Set([401, 403, 99991672, 99991677, 99991679, 230027]);
const RATE_LIMIT_ERROR_CODES = new Set([99991400]);

interface ActiveNativeP2pConfig {
  mode: Extract<EffectiveSubstituteMode, { personalSubstitute: object }>;
  owner: SubstituteTarget & { openId: string };
  epoch: number;
}

interface NativeP2pChat {
  chatId: string;
  chatName?: string;
  isExternal: boolean;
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
  /** undefined = not reconciled yet; null = unreadable/unknown authority. */
  private configKey?: string | null;
  private generation = 0;
  private active?: ActiveNativeP2pConfig;
  private blockedCredentialKey?: string;
  private rotation = 0;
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
    let key: string | null = '';
    try {
      const botConfig = this.bot();
      if (evaluateNativeOwnerSendGate(botConfig, 'personal_substitute_private_bot').allowed) {
        next = activeConfig(this.options.readMode(), this.options.larkAppId);
        if (next) key = JSON.stringify([next.mode.personalSubstitute, next.mode.targets, botConfig.nativeOwnerSendEnabled ?? null]);
      }
    } catch (error) {
      // Unknown authority stops in-flight work but is never a destructive reset.
      key = null;
      next = undefined;
      this.log.warn(`[personal-substitute-native-p2p:${this.options.larkAppId}] config read failed; polling stopped error=${error instanceof Error ? error.name : 'unknown'}`);
    }
    if (key === this.configKey) return;
    const previous = this.active;
    this.configKey = key;
    this.active = next;
    this.generation += 1;
    this.iterationController?.abort();
    if (key === null) return;
    // A confirmed disabled state or an owner switch starts a fresh generation.
    // Epoch checks in ensureOwner additionally cover edits made while stopped.
    if (!next || (previous && previous.owner.openId !== next.owner.openId)) {
      this.chatRetries.clear();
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
    let response;
    try {
      response = await (this.options.get ?? getJson)(`${origin}${path}?${params}`, {
        headers: { authorization: `Bearer ${auth.token}` },
        timeoutMs: this.requestTimeoutMs,
        freshConnection: true,
        maxResponseBytes: RESPONSE_MAX_BYTES,
        signal,
      });
    } catch (error) {
      if (signal.aborted) throw error;
      throw new NativeP2pRetryable('network');
    }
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

  /** Continue the persisted discovery chain. Every accepted page registers its
   * chats and next token atomically, so page caps never become starvation. */
  private async discoverChats(
    active: ActiveNativeP2pConfig,
    auth: { token: string; credentialKey: string },
    roundStartedAtMs: number,
    signal: AbortSignal,
  ): Promise<void> {
    let pageToken = this.store.discoveryCursor(this.options.larkAppId, active.owner.openId);
    const visited = new Set<string>();
    for (let page = 0; page < MAX_DISCOVERY_PAGES; page += 1) {
      const params = new URLSearchParams({
        types: 'p2p',
        user_id_type: 'open_id',
        sort_type: 'ByActiveTimeDesc',
        page_size: String(CHAT_PAGE_SIZE),
        ...(pageToken ? { page_token: pageToken } : {}),
      });
      const data = await this.request(auth, '/open-apis/im/v1/chats', params, signal);
      if (!Array.isArray(data.items)) {
        if (pageToken) throw new NativeP2pInvalidContinuation(pageToken);
        throw new NativeP2pRetryable('invalid_response');
      }
      const chats: NativeP2pChat[] = [];
      const pageChatIds = new Set<string>();
      for (const raw of data.items) {
        const item = record(raw);
        const chatId = nonEmptyString(item?.chat_id);
        // Never infer P2P from an id or from a missing discriminator. A group
        // row returned by a stale/proxied provider is deliberately ignored.
        if (!item || item.chat_mode !== 'p2p' || !chatId?.startsWith('oc_')
            || typeof item.external !== 'boolean' || pageChatIds.has(chatId)) continue;
        pageChatIds.add(chatId);
        chats.push({
          chatId,
          isExternal: item.external,
          ...(nonEmptyString(item.name) ? { chatName: nonEmptyString(item.name) } : {}),
        });
      }
      const next = data.has_more === true ? nonEmptyString(data.page_token) : undefined;
      if (data.has_more === true && (!next || next === pageToken || visited.has(next))) {
        if (pageToken) throw new NativeP2pInvalidContinuation(pageToken);
        throw new NativeP2pRetryable('invalid_response');
      }
      this.store.commitDiscoveryPage({
        larkAppId: this.options.larkAppId,
        ownerOpenId: active.owner.openId,
        ...(pageToken ? { requestPageToken: pageToken } : {}),
        ...(next ? { nextPageToken: next } : {}),
        chats,
        baselineAtMs: roundStartedAtMs,
      });
      if (!next) return;
      visited.add(next);
      pageToken = next;
    }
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
    const projection = {
      message_id: messageId,
      chat_id: chat.chatId,
      chat_type: 'p2p',
      message_type: messageType,
      msg_type: messageType,
      content,
      create_time: String(createdAtMs),
      mentions: raw.mentions,
    };
    const text = extractMessageTextForRouting(projection) ?? '';
    const rawMentions = Array.isArray(raw.mentions) ? raw.mentions : [];
    const mentions = rawMentions.flatMap(value => {
      const mention = record(value);
      const ids = record(mention?.id);
      return [{
        ...(nonEmptyString(mention?.key) ? { key: nonEmptyString(mention?.key) } : {}),
        ...(nonEmptyString(mention?.name) ? { name: nonEmptyString(mention?.name) } : {}),
        ...(nonEmptyString(ids?.open_id) ? { openId: nonEmptyString(ids?.open_id) } : {}),
        ...(nonEmptyString(ids?.user_id) ? { userId: nonEmptyString(ids?.user_id) } : {}),
        ...(nonEmptyString(ids?.union_id) ? { unionId: nonEmptyString(ids?.union_id) } : {}),
      }];
    });
    const self = ownerIsSender(active.owner, sender);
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

  private persistedAdmission(chatId: string, messageId: string): boolean {
    return (this.options.hasPersistedAdmission ?? ((chat, message) =>
      hasNativeP2pAdmission(this.options.larkAppId, chat, message, config.session.dataDir)))(chatId, messageId);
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
        if (alreadyPending && this.persistedAdmission(chat.chatId, converted.messageId)) {
          // The Session/FIFO/opening row committed before the cursor failed. Heal
          // only the cursor; never execute the same prompt a second time.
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
            if (!this.persistedAdmission(chat.chatId, converted.messageId)) {
              throw new NativeP2pChatFailure();
            }
          }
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
    try {
      await this.discoverChats(active, auth, roundStartedAtMs, signal);
    } catch (error) {
      if (!(error instanceof NativeP2pInvalidContinuation)) throw error;
      this.store.clearDiscoveryContinuation(
        this.options.larkAppId, active.owner.openId, error.pageToken,
      );
      // Already discovered chats remain readable in this round. The next round
      // starts a fresh discovery chain instead of retrying the rejected token.
    }
    const discovered = this.store.listChats(this.options.larkAppId, active.owner.openId);
    if (discovered.length === 0) return 0;
    const offset = this.rotation % discovered.length;
    const ordered = discovered.map((_, index) => discovered[(offset + index) % discovered.length]!);
    const selected = ordered.slice(0, MAX_CHATS_PER_ITERATION);
    this.rotation = (offset + selected.length) % discovered.length;
    let activity = 0;
    for (const chat of selected) {
      if (signal.aborted) break;
      const retry = this.chatRetries.get(chat.chatId);
      if (retry && retry.retryAt > this.now()) continue;
      try {
        activity += await this.readChat(active, auth, chat, signal);
        this.chatRetries.delete(chat.chatId);
      } catch (error) {
        if (error instanceof NativeP2pChatFailure) {
          this.noteChatFailure(chat.chatId);
          continue;
        }
        throw error;
      }
    }
    return activity;
  }

  private async run(stopSignal: AbortSignal): Promise<void> {
    let failures = 0;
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
        failures = 0;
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
        failures += 1;
        const exponential = Math.min(this.maxErrorBackoffMs,
          this.minIntervalMs * 2 ** Math.min(failures - 1, 10));
        const jitter = 0.5 + Math.min(1, Math.max(0, this.random())) * 0.5;
        const waitMs = Math.max(1, Math.floor(exponential * jitter));
        this.log.warn(`[personal-substitute-native-p2p:${this.options.larkAppId}] polling retry=${failures} kind=${error instanceof NativeP2pRetryable ? error.kind : 'state'}`);
        await this.delay(waitMs, iteration.signal);
      } finally {
        stopSignal.removeEventListener('abort', onStop);
        if (this.iterationController === iteration) this.iterationController = undefined;
      }
    }
  }
}
