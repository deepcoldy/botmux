import { dirname } from 'node:path';
import { getBot, type SubstituteTarget } from '../bot-registry.js';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { getJson, type PostJsonResult } from '../platform/platform-http.js';
import { larkHosts, normalizeBrand } from '../im/lark/lark-runtime-hosts.js';
import {
  LARK_CODE_BOT_NOT_IN_CHAT,
  LARK_CODE_CHAT_DISBANDED,
  LARK_CODE_MESSAGE_DELETED,
  LARK_CODE_MESSAGE_WITHDRAWN,
  LARK_CODE_TOPIC_NOT_FOUND,
  LARK_CODE_USER_OUT_OF_AVAILABILITY,
} from '../im/lark/lark-errors.js';
import {
  checkUserTokenScopes,
  resolveUserTokenWithScopes,
  type UserTokenScopeCheckResult,
} from '../utils/user-token.js';
import { PRIVATE_BOT_GROUP_READ_AND_REACT_OAUTH_SCOPES } from '../utils/lark-scope-catalog.js';
import { larkScopeSatisfies } from '../utils/lark-scope-match.js';
import { isNativeTopicId } from './native-topic-id.js';
import {
  nativeRoutingText,
  parseNativeInboundMentions,
} from './personal-substitute-native-mentions.js';
import {
  isPersonalSubstituteOwnerMessage,
  isPersonalSubstituteOwnerOutboundEcho,
} from '../services/personal-substitute-state-store.js';
import {
  PersonalSubstituteNativeP2pStore as PersonalSubstituteNativeGroupStore,
  type NativeP2pThread as NativeGroupThread,
} from '../services/personal-substitute-native-p2p-store.js';
import {
  hasNativeP2pAdmission as hasNativeGroupAdmission,
  hasNativeP2pSettlement as hasNativeGroupSettlement,
  recordNativeP2pSettlement as recordNativeGroupSettlement,
} from '../services/session-store.js';
import type { OwnerBotUserBot } from './owner-bot-user-send.js';
import {
  isUnprefixedMentionlessCandidate,
  matchPersonalSubstitutePrefix,
  personalSubstituteTargetMatchesSender,
  type EffectiveSubstituteMode,
} from './personal-substitute-runtime.js';
import {
  effectivePersonalSubstituteSceneTriggerPrefixes,
  personalSubstituteNativeGroupActive,
  personalSubstituteNativeP2pOwner as personalSubstituteNativeGroupOwner,
  personalSubstituteScopeRejection,
} from './personal-substitute-config.js';
import { PersonalSubstituteNativeGroupMembership } from './personal-substitute-native-group-membership.js';
import { ownerSendReady, probeLarkCapabilities } from '../platform/lark-capabilities-client.js';
import type {
  ImUserBridgeInboundIdentity,
  ImUserBridgeInboundMessage,
} from './plugins/im-user-bridge/protocol.js';

const DEFAULT_MIN_INTERVAL_MS = 1_000;
const DEFAULT_MAX_INTERVAL_MS = 15_000;
const DEFAULT_MAX_ERROR_BACKOFF_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_RECONCILE_INTERVAL_MS = 1_000;
const MAX_CHATS_PER_ITERATION = 8;
const MAX_THREADS_PER_ITERATION = 4;
const MAX_MESSAGE_PAGES_PER_CHAT = 1;
const MAX_THREAD_PAGES = 3;
const MESSAGE_PAGE_SIZE = 10;
const THREAD_MESSAGE_PAGE_SIZE = 50;
const MAX_SEED_RESOLVE_FAILURES = 3;
const CHAT_PAGE_SIZE = 20;
const NATIVE_GROUP_READ_SCOPES = PRIVATE_BOT_GROUP_READ_AND_REACT_OAUTH_SCOPES;
const REQUEST_MAX_ATTEMPTS = 3;
const REQUEST_RETRY_BASE_MS = 200;
const RESPONSE_MAX_BYTES = 2 * 1024 * 1024;
const AUTH_ERROR_CODES = new Set([401, 403, 99991672, 99991677, 99991679, 230027]);
const RATE_LIMIT_ERROR_CODES = new Set([99991400]);
/** Conclusive provider codes for deleted/disbanded threads or messages.
 * Never includes rate-limit, auth, or transient server errors. */
const THREAD_GONE_ERROR_CODES = new Set([
  LARK_CODE_BOT_NOT_IN_CHAT,
  LARK_CODE_MESSAGE_WITHDRAWN,
  LARK_CODE_USER_OUT_OF_AVAILABILITY,
  LARK_CODE_TOPIC_NOT_FOUND,
  LARK_CODE_MESSAGE_DELETED,
  LARK_CODE_CHAT_DISBANDED,
]);
const TRANSIENT_NETWORK_CODES = new Set([
  'EAI_AGAIN', 'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTDOWN', 'EHOSTUNREACH',
  'ENETDOWN', 'ENETRESET', 'ENETUNREACH', 'EPIPE', 'ERR_SOCKET_CLOSED', 'ETIMEDOUT',
]);

interface ActiveNativeGroupConfig {
  mode: Extract<EffectiveSubstituteMode, { personalSubstitute: object }>;
  owner: SubstituteTarget & { openId: string };
  epoch: number;
}

interface NativeGroupChat {
  chatId: string;
  chatName?: string;
  chatMode: 'group' | 'topic';
  isExternal: boolean;
}

type ConvertedGroupMessage = {
  message: ImUserBridgeInboundMessage;
  ownerOutboundEcho: boolean;
  createdAtMs: number;
  messageId: string;
};

export interface PersonalSubstituteNativeGroupDeliveryContext {
  nativeGroup: true;
  self: ImUserBridgeInboundIdentity;
  ownerOutboundEcho: boolean;
  unsupported?: true;
}

export interface PersonalSubstituteNativeGroupPollerOptions {
  larkAppId: string;
  readMode(): EffectiveSubstituteMode | undefined;
  bot?(): OwnerBotUserBot;
  deliver(
    message: ImUserBridgeInboundMessage,
    context: PersonalSubstituteNativeGroupDeliveryContext,
  ): Promise<void>;
  /** Exact durable Session admission proof. Errors must stop replay fail-closed. */
  hasPersistedAdmission?(chatId: string, messageId: string): boolean;
  /** Conclusive outcomes that never created a Session admission. */
  hasPersistedSettlement?(chatId: string, messageId: string): boolean;
  recordPersistedSettlement?(chatId: string, messageId: string): void;
  store?: PersonalSubstituteNativeGroupStore;
  /** Complete Bot roster + WS overlay; native reads stop while it is unknown. */
  membership?: PersonalSubstituteNativeGroupMembership;
  /** Existing non-native Botmux work must never be polled as native intake. */
  managedChatIds?(): ReadonlySet<string>;
  checkScopes?: typeof checkUserTokenScopes;
  resolveToken?: typeof resolveUserTokenWithScopes;
  probeCapabilities?: typeof probeLarkCapabilities;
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

class NativeGroupAuthStopped extends Error {}
class NativeGroupChatFailure extends Error {}
class NativeGroupChatExcluded extends Error {}
class NativeGroupThreadGone extends Error {}
class NativeGroupRetryable extends Error {
  constructor(readonly kind: 'rate_limited' | 'provider' | 'network' | 'invalid_response') {
    super(`native_group_${kind}`);
  }
}
class NativeGroupInvalidContinuation extends Error {
  constructor(readonly pageToken: string) { super('native_group_invalid_continuation'); }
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

function abortableNativeGroupDelivery<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('native_group_iteration_aborted'));
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new Error('native_group_iteration_aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([work(), aborted]).finally(() => signal.removeEventListener('abort', onAbort));
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** Provider-verified thread root. A child position always wins over any
 * apparent root evidence so timeline replies never spoof a topic root. */
function isThreadRoot(row: Record<string, unknown>, chatId: string): row is Record<string, unknown> & {
  message_id: string; thread_id: string;
} {
  return row.chat_id === chatId && row.deleted !== true
    && isNativeTopicId(row.thread_id) && row.thread_id.length <= 160
    && typeof row.message_id === 'string' && /^om_[\w-]{1,157}$/.test(row.message_id)
    && String(row.message_position) !== '-3'
    && (row.thread_message_position === undefined
      ? !row.root_id && !row.parent_id : String(row.thread_message_position) === '-1');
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

function nativeGroupChatConflict(error: unknown): boolean {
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

function activeConfig(mode: EffectiveSubstituteMode | undefined, larkAppId: string): ActiveNativeGroupConfig | undefined {
  if (!mode?.personalSubstitute || mode.personalSubstitute.targetBotAppId !== larkAppId
      || !personalSubstituteNativeGroupActive(mode.personalSubstitute)) {
    return undefined;
  }
  const owner = personalSubstituteNativeGroupOwner({ targets: mode.targets });
  return owner?.openId ? {
    mode,
    owner: { ...owner, openId: owner.openId },
    epoch: mode.personalSubstitute.nativeGroupEpoch ?? 0,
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

function ownerIsSender(owner: ActiveNativeGroupConfig['owner'], sender: ReturnType<typeof senderIdentity>): boolean {
  return !!sender && sender.senderType === 'user' && !!(
    (sender.openId && sender.openId === owner.openId)
    || (sender.userId && sender.userId === owner.userId)
    || (sender.unionId && sender.unionId === owner.unionId)
  );
}

/** One selected private Bot owns one sequential, direct-OpenAPI GROUP loop. No
 * platform callback, bridge plugin or central polling endpoint participates. */
export class PersonalSubstituteNativeGroupPoller {
  private readonly store: PersonalSubstituteNativeGroupStore;
  private readonly membership: PersonalSubstituteNativeGroupMembership;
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
  private active?: ActiveNativeGroupConfig;
  private blockedCredentialKey?: string;
  private deliveryReadiness?: { ownerKey: string; checkedAtMs: number; ready: boolean };
  private previousActiveRanks = new Map<string, number>();
  private deferredChatIds = new Set<string>();
  private stableCursorChatId?: string;
  private unverifiedThreadLogged = false;
  private readonly chatRetries = new Map<string, { count: number; retryAt: number }>();

  constructor(private readonly options: PersonalSubstituteNativeGroupPollerOptions) {
    this.store = options.store ?? new PersonalSubstituteNativeGroupStore(config.session.dataDir, 'group');
    this.membership = options.membership ?? new PersonalSubstituteNativeGroupMembership({
      larkAppId: options.larkAppId,
    });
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
    let next: ActiveNativeGroupConfig | undefined;
    let key: string | null = '';
    try {
      next = activeConfig(this.options.readMode(), this.options.larkAppId);
      if (next) key = JSON.stringify([next.mode.personalSubstitute, next.mode.targets]);
    } catch (error) {
      // Unknown authority stops in-flight work but is never a destructive reset.
      key = null;
      next = undefined;
      this.log.warn(`[personal-substitute-native-group:${this.options.larkAppId}] config read failed; polling stopped error=${error instanceof Error ? error.name : 'unknown'}`);
    }
    if (key === this.configKey) return;
    const previous = this.active;
    this.configKey = key;
    this.active = next;
    this.deliveryReadiness = undefined;
    this.generation += 1;
    this.previousActiveRanks.clear();
    this.deferredChatIds.clear();
    this.stableCursorChatId = undefined;
    this.unverifiedThreadLogged = false;
    this.iterationController?.abort();
    if (key === null) return;
    if (previous && next && previous.epoch !== next.epoch) {
      this.chatRetries.clear();
    }
    // A confirmed disabled state or an owner switch starts a fresh generation.
    // Epoch checks in ensureOwner additionally cover edits made while stopped.
    if (!next || (previous && previous.owner.openId !== next.owner.openId)) {
      this.chatRetries.clear();
      try { this.store.resetBot(this.options.larkAppId); }
      catch { this.log.warn(`[personal-substitute-native-group:${this.options.larkAppId}] failed to reset inactive cursors`); }
    }
  }

  private bot(): OwnerBotUserBot {
    return this.options.bot?.() ?? getBot(this.options.larkAppId).config;
  }

  private requiredScopes(_active: ActiveNativeGroupConfig): readonly string[] {
    return NATIVE_GROUP_READ_SCOPES;
  }

  private scopeStatus(
    bot: OwnerBotUserBot,
    active: ActiveNativeGroupConfig,
  ): UserTokenScopeCheckResult {
    return (this.options.checkScopes ?? checkUserTokenScopes)(
      bot.larkAppId, normalizeBrand(bot.brand), active.owner.openId, this.requiredScopes(active),
    );
  }

  private async authorize(
    active: ActiveNativeGroupConfig,
    signal: AbortSignal,
  ): Promise<{ token: string; credentialKey: string } | undefined> {
    const bot = this.bot();
    const requiredScopes = this.requiredScopes(active);
    const checked = this.scopeStatus(bot, active);
    const key = credentialKey(checked);
    if (this.blockedCredentialKey && this.blockedCredentialKey !== key) this.blockedCredentialKey = undefined;
    if (checked.state !== 'ready') {
      if (this.blockedCredentialKey !== key) {
        this.log.warn(`[personal-substitute-native-group:${this.options.larkAppId}] authorization required state=${checked.state} missing=${checked.missingScopes.join(',')}`);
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
      throw new NativeGroupRetryable('network');
    }
    if (signal.aborted) return undefined;
    const granted = snapshot?.scopes ?? [];
    if (!snapshot?.accessToken || !requiredScopes.every(scope =>
      granted.some(candidate => larkScopeSatisfies(scope, candidate)))) {
      this.blockedCredentialKey = key;
      this.log.warn(`[personal-substitute-native-group:${this.options.larkAppId}] resolved token is unavailable or narrower than the required grant`);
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
    const detail = path.startsWith('/open-apis/im/v1/messages/');
    const isThreadList = params.get('container_id_type') === 'thread';
    const isolated = detail || isThreadList;
    const attempts = detail ? 1 : REQUEST_MAX_ATTEMPTS;
    let response: PostJsonResult | undefined;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        const url = `${origin}${path}${params.size ? `?${params}` : ''}`;
        response = await (this.options.get ?? getJson)(url, {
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
        if (!transientNetworkError(error) || attempt === attempts - 1) {
          throw new NativeGroupRetryable('network');
        }
        await this.delay(REQUEST_RETRY_BASE_MS * 3 ** attempt, signal);
        if (signal.aborted) throw new Error('native_group_iteration_aborted');
      }
    }
    if (!response) throw new NativeGroupRetryable('network');
    if (signal.aborted) throw new Error('native_group_iteration_aborted');
    const body = record(response.json);
    const providerCode = typeof body?.code === 'number' ? body.code : Number(body?.code);
    // Explicit credential failures outrank resource-local errors, including
    // when Feishu wraps them in HTTP 200/403/5xx. An isolated HTTP 403 with a
    // non-credential code remains resource-local.
    if (response.status === 401 || AUTH_ERROR_CODES.has(providerCode)
        || (response.status === 403 && !isolated)) {
      this.blockedCredentialKey = auth.credentialKey;
      throw new NativeGroupAuthStopped();
    }
    if (response.status === 429 || RATE_LIMIT_ERROR_CODES.has(providerCode)) {
      throw new NativeGroupRetryable('rate_limited');
    }
    if (isolated && (response.status === 404 || response.status === 410
        || THREAD_GONE_ERROR_CODES.has(providerCode))) {
      throw new NativeGroupThreadGone();
    }
    if (isolated && response.status === 403) throw new NativeGroupChatFailure();
    if (detail && response.status >= 500) throw new NativeGroupRetryable('provider');
    if (response.status >= 500) {
      if (path.endsWith('/messages')) throw new NativeGroupChatFailure();
      throw new NativeGroupRetryable('provider');
    }
    const success = detail ? response.status === 200 : response.status >= 200 && response.status < 300;
    if (!success || body?.code !== 0 || !record(body.data)) {
      const pageToken = params.get('page_token');
      if (pageToken) throw new NativeGroupInvalidContinuation(pageToken);
      if ((path.endsWith('/messages') && response.status >= 400 && response.status < 500)
          || (detail && [400, 422].includes(response.status))) {
        throw new NativeGroupChatFailure();
      }
      throw new NativeGroupRetryable('invalid_response');
    }
    return record(body.data)!;
  }

  /** Read exactly one active-first page. Discovery continuations are never
   * followed or persisted, so a large account cannot turn this into a crawl. */
  private async discoverChats(
    active: ActiveNativeGroupConfig,
    auth: { token: string; credentialKey: string },
    roundStartedAtMs: number,
    excludedChatIds: ReadonlySet<string>,
    signal: AbortSignal,
  ): Promise<NativeGroupChat[]> {
    const params = new URLSearchParams({
      types: 'group',
      user_id_type: 'open_id',
      sort_type: 'ByActiveTimeDesc',
      page_size: String(CHAT_PAGE_SIZE),
    });
    const data = await this.request(auth, '/open-apis/im/v1/chats', params, signal);
    if (!Array.isArray(data.items)) throw new NativeGroupRetryable('invalid_response');
    const chats: NativeGroupChat[] = [];
    const seenChatIds = new Set<string>();
    for (const raw of data.items) {
      const item = record(raw);
      const chatId = nonEmptyString(item?.chat_id);
      const chatMode = item?.chat_mode;
      if (!item || (chatMode !== 'group' && chatMode !== 'topic') || !chatId?.startsWith('oc_')
          || typeof item.external !== 'boolean' || seenChatIds.has(chatId) || excludedChatIds.has(chatId)) continue;
      // Scope and explicit exclusions are applied before cursor registration or
      // message reads, not after a message has already reached admission.
      if (personalSubstituteScopeRejection(active.mode.personalSubstitute, 'group', chatId, [chatId])) continue;
      seenChatIds.add(chatId);
      chats.push({
        chatId,
        chatMode,
        isExternal: item.external,
        ...(nonEmptyString(item.name) ? { chatName: nonEmptyString(item.name) } : {}),
      });
    }
    this.store.registerDiscoveredChats({
      larkAppId: this.options.larkAppId,
      ownerOpenId: active.owner.openId,
      chats,
      discoveredAtMs: roundStartedAtMs,
    });
    return chats;
  }

  private inboundMessage(
    active: ActiveNativeGroupConfig,
    chat: NativeGroupChat,
    raw: Record<string, unknown>,
  ): ConvertedGroupMessage | undefined {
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
      chat_type: 'group',
      message_type: messageType,
      msg_type: messageType,
      content,
      create_time: String(createdAtMs),
      mentions: rawMentions,
    };
    const text = nativeRoutingText(messageType, content, projection, mentions);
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
    const topicRoot = isThreadRoot(raw, chat.chatId);
    const rootMessageId = topicRoot ? undefined : nonEmptyString(raw.root_id);
    const parentMessageId = topicRoot ? undefined : nonEmptyString(raw.parent_id);
    return {
      messageId,
      createdAtMs,
      ownerOutboundEcho,
      message: {
        eventId: `native-group:${messageId}`,
        providerMessageId: messageId,
        openMessageId: messageId,
        chatId: chat.chatId,
        providerChatId: chat.chatId,
        openChatId: chat.chatId,
        chatType: 'group',
        chatMode: chat.chatMode,
        ...(chat.chatName ? { chatName: chat.chatName } : {}),
        isExternal: chat.isExternal,
        ...(rootMessageId ? { rootMessageId } : {}),
        ...(parentMessageId ? { parentMessageId } : {}),
        ...(topicRoot ? { nativeTopicRoot: true as const } : {}),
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

  private hasPersistedAdmission(chatId: string, messageId: string): boolean {
    const dataDir = dirname(this.store.filename);
    return (this.options.hasPersistedAdmission ?? ((chat, message) =>
      hasNativeGroupAdmission(this.options.larkAppId, chat, message, dataDir)))(chatId, messageId);
  }

  private persistedOutcome(chatId: string, messageId: string): boolean {
    const dataDir = dirname(this.store.filename);
    if (this.hasPersistedAdmission(chatId, messageId)) return true;
    return (this.options.hasPersistedSettlement ?? ((chat, message) =>
      hasNativeGroupSettlement(this.options.larkAppId, chat, message, dataDir)))(chatId, messageId);
  }

  private recordSettlement(chatId: string, messageId: string): void {
    (this.options.recordPersistedSettlement ?? ((chat, message) =>
      recordNativeGroupSettlement(this.options.larkAppId, chat, message, dirname(this.store.filename))))(chatId, messageId);
  }

  private noteUnverifiedThread(): void {
    if (this.unverifiedThreadLogged) return;
    this.unverifiedThreadLogged = true;
    this.log.warn('[personal-substitute-native-group] unverified_thread: inconsistent topic evidence, delivery suppressed');
  }

  /** Bound QPM in noisy groups: allowlisted chats track every verified root,
   * while broad-scope groups only open slots for threads with trigger potential
   * (already tracked, previously admitted, owner-authored, @owner, or prefixed). */
  private hasThreadTriggerPotential(
    active: ActiveNativeGroupConfig,
    chat: NativeGroupChat,
    messageId: string,
    converted: ConvertedGroupMessage | undefined,
    knownTopics: ReadonlyMap<string, string | undefined>,
  ): boolean {
    if (knownTopics.has(messageId)) return true;
    if (this.hasPersistedAdmission(chat.chatId, messageId)) return true;
    const cfg = active.mode.personalSubstitute;
    if (cfg.chatScope === 'allowlist') return true;
    if (!converted || converted.message.sender.senderType !== 'user' || converted.ownerOutboundEcho) return false;
    // Intentionally track owner-authored topic roots so colleagues can follow
    // up with @owner inside the thread; bounded by the 64-slot LRU + 4 threads/round cap.
    if (converted.message.sender.isSelf) return true;
    if (converted.message.mentions.some(mention =>
      mention.isSelf === true || active.mode.targets.some(target => personalSubstituteTargetMatchesSender(target, mention)),
    )) return true;
    if (isUnprefixedMentionlessCandidate(cfg)) return true;
    const prefixes = effectivePersonalSubstituteSceneTriggerPrefixes(cfg, 'group');
    return prefixes.length > 0 && !!matchPersonalSubstitutePrefix(converted.message.text, prefixes);
  }

  private async deliverCandidate(
    active: ActiveNativeGroupConfig,
    chat: NativeGroupChat,
    converted: ConvertedGroupMessage,
    signal: AbortSignal,
    thread?: NativeGroupThread,
  ): Promise<boolean> {
    const appId = this.options.larkAppId;
    const owner = active.owner;
    const { messageId, createdAtMs } = converted;
    if (await this.chatExcluded(active, chat.chatId, signal)) throw new NativeGroupChatExcluded();
    // Durable admission/settlement is authoritative for every candidate,
    // not only a pending marker: capacity eviction may have removed that
    // marker and its settled ledger before an already-handled chat returns.
    let processed = false;
    if (!this.persistedOutcome(chat.chatId, messageId)) {
      processed = true;
      if (thread) {
        thread.pending = messageId;
        if (!this.store.updateThread(appId, owner.openId, active.epoch, thread, 'claim')) {
          throw new NativeGroupChatFailure();
        }
      } else {
        this.store.claimMessage(appId, owner.openId, chat.chatId, messageId);
      }
      try {
        // Owner user messages reach the echo/presence/pause/explicit-prefix gate.
        // Inside tracked threads, skip confirmed outbound echoes and recorded AI
        // receipts directly; bot messages stay settled locally with zero LLM work.
        const route = converted.message.sender.senderType === 'user'
          && (!thread || (!converted.ownerOutboundEcho && !isPersonalSubstituteOwnerMessage(appId, chat.chatId, messageId)));
        if (route) {
          await abortableNativeGroupDelivery(() => this.options.deliver(converted.message, {
            nativeGroup: true,
            self: {
              openId: owner.openId,
              ...(owner.userId ? { userId: owner.userId } : {}),
              ...(owner.unionId ? { unionId: owner.unionId } : {}),
              ...(owner.name ? { name: owner.name } : {}),
            },
            ownerOutboundEcho: converted.ownerOutboundEcho,
            ...(converted.message.hasAttachments ? { unsupported: true as const } : {}),
          }), signal);
        }
      } catch {
        // A post-admission cleanup failure is not a pre-ingress rejection.
        // The durable FIFO/opening write owns the turn; only heal the cursor.
        if (!this.persistedOutcome(chat.chatId, messageId)) {
          throw new NativeGroupChatFailure();
        }
      }
      // Persist the conclusive outcome before healing the JSON cursor. A
      // crash between these writes leaves pending proof and replays only the
      // SQLite settlement check, never the business handler.
      this.recordSettlement(chat.chatId, messageId);
      if (signal.aborted) return processed;
    }
    if (thread) {
      delete thread.pending;
      thread.settled.push(messageId);
      thread.lastActivityMs = Math.max(thread.lastActivityMs, createdAtMs);
      this.store.updateThread(appId, owner.openId, active.epoch, thread, 'settle');
    } else {
      this.store.settleMessage(appId, owner.openId, chat.chatId, messageId, createdAtMs);
    }
    return processed;
  }

  private async currentExclusions(active: ActiveNativeGroupConfig, signal: AbortSignal): Promise<ReadonlySet<string>> {
    const botChatIds = await this.membership.snapshot(signal);
    return new Set([
      ...botChatIds,
      ...(this.options.managedChatIds?.() ?? []),
      ...(active.mode.personalSubstitute.excludedChats ?? []),
    ]);
  }

  private async chatExcluded(active: ActiveNativeGroupConfig, chatId: string, signal: AbortSignal): Promise<boolean> {
    // Config, Bot membership and managed-session authority can all change while
    // discovery or a previous delivery is awaiting. Re-read them before every
    // durable claim so a newly excluded chat is deferred, never settled.
    this.reconcile();
    if (signal.aborted || this.active !== active) return true;
    const excluded = await this.currentExclusions(active, signal);
    return signal.aborted || excluded.has(chatId)
      || personalSubstituteScopeRejection(active.mode.personalSubstitute, 'group', chatId, [chatId]) !== undefined;
  }

  private async readChat(
    active: ActiveNativeGroupConfig,
    auth: { token: string; credentialKey: string },
    chat: NativeGroupChat,
    signal: AbortSignal,
  ): Promise<number> {
    let cursor = this.store.cursor(this.options.larkAppId, active.owner.openId, chat.chatId);
    if (!cursor) throw new Error('native_group_chat_not_initialized');
    let activity = 0;
    let knownTopics: Map<string, string | undefined> | undefined;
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
        if (!Array.isArray(data.items)) throw new NativeGroupChatFailure();
      } catch (error) {
        if (error instanceof NativeGroupInvalidContinuation) {
          this.store.clearChatContinuation(
            this.options.larkAppId, active.owner.openId, chat.chatId, error.pageToken,
          );
          return activity;
        }
        if (error instanceof NativeGroupRetryable
            && (error.kind === 'invalid_response' || error.kind === 'network' || error.kind === 'provider')) {
          // Bounded request retries have already run. Isolate the remaining
          // failure to this chat instead of backing off every group.
          throw new NativeGroupChatFailure();
        }
        throw error;
      }
      for (const value of data.items) {
        if (signal.aborted) throw new Error('native_group_iteration_aborted');
        const raw = record(value);
        if (!raw || (nonEmptyString(raw.chat_id) && raw.chat_id !== chat.chatId) || raw.deleted === true) continue;
        const converted = this.inboundMessage(active, chat, raw);
        if (raw.thread_id !== undefined) {
          if (!isThreadRoot(raw, chat.chatId)) {
            this.noteUnverifiedThread();
            continue;
          }
          knownTopics ??= new Map(this.store.trackedThreads(this.options.larkAppId, active.owner.openId)
            .filter(({ thread }) => thread.chatId === chat.chatId)
            .map(({ thread }) => [thread.rootMessageId, thread.threadId]));
          if (knownTopics.get(raw.message_id) !== raw.thread_id
              && this.hasThreadTriggerPotential(active, chat, raw.message_id, converted, knownTopics)) {
            const created = Number(raw.create_time);
            if (this.store.trackThread(this.options.larkAppId, active.owner.openId, active.epoch, {
              chatId: chat.chatId,
              rootMessageId: raw.message_id,
              threadId: raw.thread_id,
              lastActivityMs: Number.isSafeInteger(created) && created >= 0 ? created : 0,
            }, this.now())) {
              knownTopics.set(raw.message_id, raw.thread_id);
            }
          }
        }
        if (!converted || cursor!.settledMessageIds.has(converted.messageId)) continue;
        const alreadyPending = cursor!.pendingMessageIds.has(converted.messageId);
        // A pending message may be older than a later watermark in the same
        // interrupted page. Only that durable pending marker bypasses this filter.
        if (converted.createdAtMs < cursor!.watermarkMs && !alreadyPending) continue;
        await this.deliverCandidate(active, chat, converted, signal);
        if (signal.aborted) return activity;
        cursor = this.store.cursor(this.options.larkAppId, active.owner.openId, chat.chatId);
        if (!cursor) throw new Error('native_group_chat_not_initialized');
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
        throw new NativeGroupChatFailure();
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
      if (!cursor) throw new Error('native_group_chat_not_initialized');
      if (!next) break;
      visited.add(next);
      pageToken = next;
    }
    return activity;
  }

  private async readThread(
    active: ActiveNativeGroupConfig,
    auth: { token: string; credentialKey: string },
    chat: NativeGroupChat,
    thread: NativeGroupThread,
    baselineAtMs: number,
    signal: AbortSignal,
  ): Promise<number> {
    const appId = this.options.larkAppId;
    const ownerId = active.owner.openId;
    if (!thread.threadId) {
      // A successful reply_in_thread POST is never repeated to obtain a missing
      // topic id; resolve it once via the owner user token on the root message.
      const data = await this.request(
        auth,
        `/open-apis/im/v1/messages/${encodeURIComponent(thread.rootMessageId)}`,
        new URLSearchParams(),
        signal,
      );
      if (signal.aborted) return 0;
      if (!Array.isArray(data.items)) throw new NativeGroupChatFailure();
      const root = record(data.items[0]);
      if (!root || root.deleted === true) throw new NativeGroupThreadGone();
      // thread.rootMessageId is already host-authenticated from a committed
      // reply_in_thread POST. A regular-group quote-reply turned thread root
      // retains its original root_id/parent_id, so validate chat/thread/position
      // without requiring root_id/parent_id to be absent.
      const resolvedThreadId = isNativeTopicId(root.thread_id) && root.thread_id.length <= 160
        ? root.thread_id : undefined;
      const validSeedRoot = root.message_id === thread.rootMessageId
        && root.chat_id === chat.chatId
        && !!resolvedThreadId
        && String(root.message_position) !== '-3'
        && (root.thread_message_position === undefined || String(root.thread_message_position) === '-1');
      if (!validSeedRoot
          || !this.store.trackThread(appId, ownerId, active.epoch, { ...thread, threadId: resolvedThreadId }, this.now())) {
        throw new NativeGroupChatFailure();
      }
      thread.threadId = resolvedThreadId;
    }
    const rows: Array<{ converted: ConvertedGroupMessage; position: number }> = [];
    const seenIds = new Set<string>();
    const visitedTokens = new Set<string>();
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_THREAD_PAGES; page += 1) {
      const data = await this.request(auth, '/open-apis/im/v1/messages', new URLSearchParams({
        container_id_type: 'thread',
        container_id: thread.threadId,
        sort_type: 'ByCreateTimeDesc',
        page_size: String(THREAD_MESSAGE_PAGE_SIZE),
        with_sender_name: 'true',
        ...(pageToken ? { page_token: pageToken } : {}),
      }), signal);
      if (!Array.isArray(data.items)) throw new NativeGroupChatFailure();
      let hitWatermarkOrSettled = false;
      for (const value of data.items.slice(0, THREAD_MESSAGE_PAGE_SIZE)) {
        const raw = record(value);
        if (!raw || raw.deleted === true || raw.message_id === thread.rootMessageId) continue;
        // Fail-closed on missing/mismatched chat_id, thread_id, or root_id so a
        // spoofed or cross-chat provider row can never enter this group thread.
        if (raw.chat_id !== chat.chatId || raw.thread_id !== thread.threadId
            || raw.root_id !== thread.rootMessageId
            || (raw.parent_id !== undefined && raw.parent_id === raw.message_id)) {
          this.noteUnverifiedThread();
          continue;
        }
        const converted = this.inboundMessage(active, chat, raw);
        if (!converted || seenIds.has(converted.messageId)) continue;
        seenIds.add(converted.messageId);
        if (converted.createdAtMs < baselineAtMs) {
          hitWatermarkOrSettled = true;
          continue;
        }
        if (thread.settled.includes(converted.messageId)) {
          hitWatermarkOrSettled = true;
          continue;
        }
        const position = Number(raw.thread_message_position ?? NaN);
        rows.push({
          converted,
          position: Number.isSafeInteger(position) && position >= 0 ? position : Number.MAX_SAFE_INTEGER,
        });
      }
      const next = data.has_more === true ? nonEmptyString(data.page_token) : undefined;
      if (!next || hitWatermarkOrSettled || visitedTokens.has(next)) break;
      visitedTokens.add(next);
      pageToken = next;
    }
    rows.sort((a, b) => a.position - b.position || a.converted.createdAtMs - b.converted.createdAtMs);
    let activity = 0;
    for (const { converted } of rows) {
      if (signal.aborted) break;
      if (thread.settled.includes(converted.messageId)) continue;
      if (await this.deliverCandidate(active, chat, converted, signal, thread)) {
        activity += 1;
      }
    }
    // If an earlier failed delivery's message was deleted/recalled (so it is no
    // longer returned by the thread listing), clear the zombie pending marker so
    // it cannot pin an LRU slot for 7 days.
    if (!signal.aborted && thread.pending && !rows.some(r => r.converted.messageId === thread.pending)) {
      delete thread.pending;
      this.store.updateThread(appId, ownerId, active.epoch, thread, 'settle');
    }
    return activity;
  }

  private async readThreads(
    active: ActiveNativeGroupConfig,
    auth: { token: string; credentialKey: string },
    excludedChatIds: ReadonlySet<string>,
    signal: AbortSignal,
  ): Promise<number> {
    const appId = this.options.larkAppId;
    const ownerId = active.owner.openId;
    const threads = this.store.trackedThreads(appId, ownerId);
    const roots = new Set(threads.map(({ thread }) => thread.rootMessageId));
    for (const id of this.chatRetries.keys()) {
      if (id.startsWith('om_') && !roots.has(id)) this.chatRetries.delete(id);
    }
    let activity = 0;
    let remaining = MAX_THREADS_PER_ITERATION;
    for (const { thread, chat, baselineAtMs } of threads) {
      if (signal.aborted || !remaining) break;
      if (!chat?.chatMode || excludedChatIds.has(thread.chatId)
          || personalSubstituteScopeRejection(active.mode.personalSubstitute, 'group', thread.chatId, [thread.chatId])) {
        continue;
      }
      const key = thread.rootMessageId;
      if ((this.chatRetries.get(key)?.retryAt ?? 0) > this.now()) continue;
      remaining -= 1;
      try {
        activity += await this.readThread(active, auth, {
          chatId: chat.chatId,
          chatMode: chat.chatMode,
          isExternal: chat.isExternal,
          ...(chat.chatName ? { chatName: chat.chatName } : {}),
        }, thread, baselineAtMs, signal);
        if (!signal.aborted) this.chatRetries.delete(key);
      } catch (error) {
        if (signal.aborted) throw error;
        if (error instanceof NativeGroupChatExcluded) continue;
        if (error instanceof NativeGroupThreadGone) {
          this.store.updateThread(appId, ownerId, active.epoch, thread, 'remove');
          this.chatRetries.delete(key);
          continue;
        }
        if (!thread.threadId && error instanceof NativeGroupChatFailure) {
          this.noteChatFailure(key);
          if ((this.chatRetries.get(key)?.count ?? 0) >= MAX_SEED_RESOLVE_FAILURES) {
            this.store.updateThread(appId, ownerId, active.epoch, thread, 'discard');
            this.chatRetries.delete(key);
          }
          continue;
        }
        if (error instanceof NativeGroupChatFailure || error instanceof NativeGroupInvalidContinuation
            || nativeGroupChatConflict(error)
            || (error instanceof NativeGroupRetryable && error.kind !== 'rate_limited')) {
          // Transient network/5xx/invalid-continuation/isolated errors keep the
          // valid thread tracked and back off only this thread; never evict it
          // or trigger global poller backoff.
          this.noteChatFailure(key);
        } else {
          // Auth revocation, rate-limit (429), or fatal storage errors stop the
          // round without evicting or rotating past this thread.
          throw error;
        }
      }
      if (!signal.aborted) this.store.updateThread(appId, ownerId, active.epoch, thread, 'rotate');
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
      this.log.warn(`[personal-substitute-native-group:${this.options.larkAppId}] isolated chat failure count=${count}`);
    }
  }

  private async centralDeliveryReady(active: ActiveNativeGroupConfig, signal: AbortSignal): Promise<boolean> {
    const ownerKey = `${active.owner.openId}:${active.owner.unionId ?? ''}`;
    const cached = this.deliveryReadiness;
    if (cached?.ownerKey === ownerKey && this.now() - cached.checkedAtMs >= 0
        && this.now() - cached.checkedAtMs < 15_000) return cached.ready;
    let ready = false;
    try {
      const bot = this.bot();
      const platformUrl = bot.larkTransport?.mode === 'hosted' && bot.larkTransport.platformUrl
        ? bot.larkTransport.platformUrl : undefined;
      const probe = await (this.options.probeCapabilities ?? probeLarkCapabilities)({
        ...(active.owner.unionId ? { unionId: active.owner.unionId } : {}),
      }, { signal, ...(platformUrl ? { platformUrl } : {}) });
      ready = ownerSendReady(probe);
    } catch (error) {
      if (signal.aborted) throw error;
      this.log.warn(`[personal-substitute-native-group:${this.options.larkAppId}] centralized owner delivery is unavailable; polling paused`);
    }
    this.deliveryReadiness = { ownerKey, checkedAtMs: this.now(), ready };
    return ready;
  }

  private async iteration(active: ActiveNativeGroupConfig, signal: AbortSignal): Promise<number> {
    const roundStartedAtMs = this.now();
    const auth = await this.authorize(active, signal);
    if (!auth || signal.aborted) return 0;
    if (!await this.centralDeliveryReady(active, signal) || signal.aborted) return 0;
    // Authorization precedes first baseline creation: enabling while still
    // unauthorized must not make the later first authorized round replay a gap.
    this.store.ensureOwner(this.options.larkAppId, active.owner.openId, active.epoch, this.now());
    const excludedChatIds = await this.currentExclusions(active, signal);
    if (signal.aborted) return 0;
    const discovered = await this.discoverChats(active, auth, roundStartedAtMs, excludedChatIds, signal);
    // Discovery itself can yield while Bot membership, a managed session or the
    // allowlist changes. Revalidate before any chat is scheduled.
    this.reconcile();
    if (signal.aborted || this.active !== active) return 0;
    const liveExcludedChatIds = await this.currentExclusions(active, signal);
    const activeWindow = discovered.filter(chat => !liveExcludedChatIds.has(chat.chatId)
      && !personalSubstituteScopeRejection(active.mode.personalSubstitute, 'group', chat.chatId, [chat.chatId]));
    const currentRanks = new Map(activeWindow.map((chat, rank) => [chat.chatId, rank]));
    const rankChanged = currentRanks.size !== this.previousActiveRanks.size
      || [...currentRanks].some(([chatId, rank]) => this.previousActiveRanks.get(chatId) !== rank)
      || [...this.previousActiveRanks.keys()].some(chatId => !currentRanks.has(chatId));
    const interrupted = this.store.listInterruptedChats(this.options.larkAppId, active.owner.openId)
      .filter((chat): chat is NativeGroupChat => !liveExcludedChatIds.has(chat.chatId) && chat.chatMode !== undefined
        && !personalSubstituteScopeRejection(active.mode.personalSubstitute, 'group', chat.chatId, [chat.chatId]));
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
    const selected: NativeGroupChat[] = [];
    const nextDeferred: string[] = [];
    const seenChatIds = new Set<string>();
    let selectedInterrupted = 0;
    for (const chat of [...deferred, ...interrupted, ...promoted, ...stableOrdered]) {
      if (seenChatIds.has(chat.chatId)) continue;
      seenChatIds.add(chat.chatId);
      // Backoff delays an item without consuming a slot; its FIFO age is kept.
      if (inBackoff(chat.chatId)) {
        nextDeferred.push(chat.chatId);
        continue;
      }
      const interruptedLaneFull = hasReadyActiveCandidate && interruptedIds.has(chat.chatId)
        && selectedInterrupted >= MAX_CHATS_PER_ITERATION - 1;
      if (selected.length >= MAX_CHATS_PER_ITERATION || interruptedLaneFull) {
        nextDeferred.push(chat.chatId);
        continue;
      }
      selected.push(chat);
      if (interruptedIds.has(chat.chatId)) selectedInterrupted += 1;
    }
    this.deferredChatIds = new Set(nextDeferred);
    const lastStable = [...selected].reverse().find(chat => stableIds.has(chat.chatId));
    if (lastStable) this.stableCursorChatId = lastStable.chatId;
    else if (activeWindow.length === 0) this.stableCursorChatId = undefined;
    this.previousActiveRanks = currentRanks;
    let activity = rankChanged ? 1 : 0;
    for (const chat of selected) {
      if (signal.aborted) break;
      try {
        activity += await this.readChat(active, auth, chat, signal);
        this.chatRetries.delete(chat.chatId);
      } catch (error) {
        if (signal.aborted) throw error;
        if (error instanceof NativeGroupChatExcluded) continue;
        if (error instanceof NativeGroupChatFailure || nativeGroupChatConflict(error)) {
          // A deterministic id conflict is isolated to this chat. Uncertain
          // SQLite busy/corruption errors still abort the whole round fail-closed.
          this.noteChatFailure(chat.chatId);
          continue;
        }
        throw error;
      }
    }
    if (!signal.aborted) {
      activity += await this.readThreads(active, auth, liveExcludedChatIds, signal);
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
        if (error instanceof NativeGroupAuthStopped) {
          this.log.warn(`[personal-substitute-native-group:${this.options.larkAppId}] provider revoked or rejected authorization; polling is stopped until reauthorization`);
          continue;
        }
        failures += 1;
        const exponential = Math.min(this.maxErrorBackoffMs,
          this.minIntervalMs * 2 ** Math.min(failures - 1, 10));
        const jitter = 0.5 + Math.min(1, Math.max(0, this.random())) * 0.5;
        const waitMs = Math.max(1, Math.floor(exponential * jitter));
        this.log.warn(`[personal-substitute-native-group:${this.options.larkAppId}] polling retry=${failures} kind=${error instanceof NativeGroupRetryable ? error.kind : 'state'}`);
        await this.delay(waitMs, iteration.signal);
      } finally {
        stopSignal.removeEventListener('abort', onStop);
        if (this.iterationController === iteration) this.iterationController = undefined;
      }
    }
  }
}
