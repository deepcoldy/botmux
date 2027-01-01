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
import { PRIVATE_BOT_GROUP_READ_AND_REACT_OAUTH_SCOPES } from '../utils/lark-scope-catalog.js';
import { larkScopeSatisfies } from '../utils/lark-scope-match.js';
import {
  nativeRoutingText,
  parseNativeInboundMentions,
} from './personal-substitute-native-mentions.js';
import { isPersonalSubstituteOwnerOutboundEcho } from '../services/personal-substitute-state-store.js';
import {
  nativePageIsBehind,
  nativeReadPositionMs,
  PersonalSubstituteNativeP2pStore as PersonalSubstituteNativeGroupStore,
} from '../services/personal-substitute-native-p2p-store.js';
import type {
  NativeP2pActiveThread,
  NativeP2pChatMetadata,
  NativeP2pThreadDiscovery,
  NativeP2pThreadMetadata,
} from '../services/personal-substitute-native-p2p-store.js';
import {
  hasNativeP2pAdmission as hasNativeGroupAdmission,
  hasNativeP2pSettlement as hasNativeGroupSettlement,
  recordNativeP2pSettlement as recordNativeGroupSettlement,
} from '../services/session-store.js';
import type { OwnerBotUserBot } from './owner-bot-user-send.js';
import type { EffectiveSubstituteMode } from './personal-substitute-runtime.js';
import {
  personalSubstituteNativeGroupActive,
  personalSubstituteNativeP2pOwner as personalSubstituteNativeGroupOwner,
} from './personal-substitute-config.js';
import { PersonalSubstituteNativeGroupMembership } from './personal-substitute-native-group-membership.js';
import {
  NativeGroupThreadLookback,
  type NativeGroupLookbackProbe,
  type NativeGroupLookbackRoot,
} from './personal-substitute-native-group-lookback.js';
import { ownerSendReady, probeLarkCapabilities } from '../platform/lark-capabilities-client.js';
import type {
  ImUserBridgeInboundIdentity,
  ImUserBridgeInboundMessage,
} from './plugins/im-user-bridge/protocol.js';
import { isNativeTopicId } from './native-topic-id.js';
import {
  boundedDelivery,
  CHAT_DELIVERY_GIVE_UP_MS,
  CredentialBackoff,
  FailingDeliveries,
  type PersonalSubstituteIntakeState,
  type PersonalSubstituteUnansweredQuestion,
} from './personal-substitute-intake-health.js';

const DEFAULT_MIN_INTERVAL_MS = 1_000;
const DEFAULT_MAX_INTERVAL_MS = 15_000;
const DEFAULT_MAX_ERROR_BACKOFF_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_RECONCILE_INTERVAL_MS = 1_000;
const MAX_CHATS_PER_ITERATION = 8;
const MAX_THREADS_PER_ITERATION = 8;
const MAX_ACTIVE_THREADS_PER_CHAT = 8;
const DEFAULT_THREAD_ACTIVE_TTL_MS = 15 * 60_000;
const MAX_MESSAGE_PAGES_PER_CHAT = 1;
const MESSAGE_PAGE_SIZE = 10;
/** Lark ignores start_time for a topic, so every sweep walks it from the root.
 * The API maximum keeps a long topic from taking many rounds to reach its end. */
const THREAD_PAGE_SIZE = 50;
const LOOKBACK_PAGE_SIZE = 50;
const MAX_LOOKBACKS_PER_ITERATION = 2;
/** Enough to spend the lookback's whole request budget at the slowest cadence. */
const MAX_LOOKBACK_PROBES_PER_ITERATION = 16;
/** A thousand replies within the answerable time is not a real topic; give up
 * and retry later rather than follow a provider that always has one more page. */
const MAX_PAGES_PER_PROBE = 20;
/** A slow provider must not turn the lookback into a delay for ordinary reads. */
const LOOKBACK_TIME_LIMIT_MS = 10_000;
const CHAT_PAGE_SIZE = 20;
const NATIVE_GROUP_READ_SCOPES = PRIVATE_BOT_GROUP_READ_AND_REACT_OAUTH_SCOPES;
const REQUEST_MAX_ATTEMPTS = 3;
const REQUEST_RETRY_BASE_MS = 200;
const RESPONSE_MAX_BYTES = 2 * 1024 * 1024;
/** These refuse the credential itself. */
const AUTH_ERROR_CODES = new Set([401, 99991672, 99991677, 99991679]);
/** These refuse one resource: when a chat's messages are requested, that chat. */
const DENIED_ERROR_CODES = new Set([403, 230027]);
const RATE_LIMIT_ERROR_CODES = new Set([99991400]);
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

export interface PersonalSubstituteNativeGroupThreadHint {
  chatId: string;
  /** Direct hint when the restored Session already persisted its native topic id. */
  threadId?: string;
  /** A normal-group thread reply may learn omt_ only from the later chat listing. */
  rootMessageId: string;
  /** Last durable Session activity; also the first safe cold-start read position. */
  activeAtMs: number;
  chatMode?: 'group' | 'topic';
  isExternal?: boolean;
  chatName?: string;
}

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
  /** Live/recent native Sessions keep old topics discoverable after the chat
   * leaves the provider's active-first page. Root-only hints are resolved by readChat. */
  activeThreadHints?(): readonly PersonalSubstituteNativeGroupThreadHint[];
  /** How reading is going, after every round that could tell. */
  onIntakeState?(state: PersonalSubstituteIntakeState): void;
  /** A question was skipped because handling it kept failing. */
  onUnanswered?(question: PersonalSubstituteUnansweredQuestion): void;
  /** How long one delivery may take before it counts as failed. */
  deliveryTimeoutMs?: number;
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
  threadActiveTtlMs?: number;
  maxActiveThreadsPerChat?: number;
  maxThreadsPerIteration?: number;
  log?: Pick<typeof logger, 'info' | 'warn' | 'error'>;
}

class NativeGroupAuthStopped extends Error {}
class NativeGroupChatFailure extends Error {}
/** The chat was read; handling one of its messages failed. */
class NativeGroupDeliveryFailure extends NativeGroupChatFailure {}
class NativeGroupChatDenied extends NativeGroupChatFailure {}
class NativeGroupChatExcluded extends Error {}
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
  const restIdTypeSnake = nonEmptyString(sender.id_type);
  const restIdTypeCamel = nonEmptyString(sender.idType);
  if (restIdTypeSnake && restIdTypeCamel && restIdTypeSnake !== restIdTypeCamel) return undefined;
  const restIdType = restIdTypeSnake ?? restIdTypeCamel;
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

/** Topic container of one listed message and, when it is provable, its root. */
function messageTopic(raw: Record<string, unknown>): { threadId: string; rootMessageId?: string } | undefined {
  const threadId = nonEmptyString(raw.thread_id);
  if (!isNativeTopicId(threadId)) return undefined;
  const rootMessageId = nonEmptyString(raw.root_id)
    ?? (nonEmptyString(raw.parent_id) ? undefined : nonEmptyString(raw.message_id));
  return { threadId, ...(rootMessageId?.startsWith('om_') ? { rootMessageId } : {}) };
}

function messageCreatedAtMs(raw: Record<string, unknown>): number | undefined {
  const createdAtMs = Number(raw.create_time ?? NaN);
  return Number.isSafeInteger(createdAtMs) && createdAtMs >= 0 ? createdAtMs : undefined;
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
  private readonly threadActiveTtlMs: number;
  private readonly maxActiveThreadsPerChat: number;
  private readonly maxThreadsPerIteration: number;
  private desiredRunning = false;
  private stopController?: AbortController;
  private iterationController?: AbortController;
  private running?: Promise<void>;
  private reconcileTimer?: ReturnType<typeof setInterval>;
  /** undefined = not reconciled yet; null = unreadable/unknown authority. */
  private configKey?: string | null;
  private generation = 0;
  private active?: ActiveNativeGroupConfig;
  private readonly credential = new CredentialBackoff();
  private reportedScopeProblem?: string;
  private readonly failingDeliveries: FailingDeliveries;
  /** Whether this round could read messages; unset while it has not tried. */
  private roundVerdict?: 'ok' | 'credential' | 'provider';
  private deliveryReadiness?: { ownerKey: string; checkedAtMs: number; ready: boolean };
  private previousActiveRanks = new Map<string, number>();
  private deferredChatIds = new Set<string>();
  private stableCursorChatId?: string;
  private readonly chatRetries = new Map<string, { count: number; retryAt: number }>();
  private readonly threadRetries = new Map<string, { count: number; retryAt: number }>();
  /** Topics with an unread reply that the topic read has not reached yet. */
  private readonly awaitedThreads = new Set<string>();
  private readonly lookback = new NativeGroupThreadLookback();

  constructor(private readonly options: PersonalSubstituteNativeGroupPollerOptions) {
    this.store = options.store ?? new PersonalSubstituteNativeGroupStore(config.session.dataDir, 'group');
    this.membership = options.membership ?? new PersonalSubstituteNativeGroupMembership({
      larkAppId: options.larkAppId,
    });
    this.log = options.log ?? logger;
    this.failingDeliveries = new FailingDeliveries(CHAT_DELIVERY_GIVE_UP_MS, question => {
      this.log.warn(`[personal-substitute-native-group:${options.larkAppId}] skipped message=${question.messageId} after repeated delivery failures error=${question.reason}`);
      options.onUnanswered?.(question);
    });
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
    this.threadActiveTtlMs = boundedInteger(
      options.threadActiveTtlMs, DEFAULT_THREAD_ACTIVE_TTL_MS, 1_000, 24 * 60 * 60_000,
    );
    this.maxActiveThreadsPerChat = boundedInteger(
      options.maxActiveThreadsPerChat, MAX_ACTIVE_THREADS_PER_CHAT, 1, 16,
    );
    this.maxThreadsPerIteration = boundedInteger(
      options.maxThreadsPerIteration, MAX_THREADS_PER_ITERATION, 1, 32,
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
    this.iterationController?.abort();
    if (key === null) return;
    if (!next || (previous && (previous.owner.openId !== next.owner.openId || previous.epoch !== next.epoch))) {
      this.lookback.reset();
    }
    // A confirmed disabled state or an owner switch starts a fresh generation.
    // Epoch checks in ensureOwner additionally cover edits made while stopped.
    if (!next || (previous && previous.owner.openId !== next.owner.openId)) {
      this.chatRetries.clear();
      this.threadRetries.clear();
      this.awaitedThreads.clear();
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
    if (checked.state !== 'ready') {
      this.options.onIntakeState?.({ state: 'stalled', problem: 'authorization' });
      if (this.reportedScopeProblem !== key) {
        this.log.warn(`[personal-substitute-native-group:${this.options.larkAppId}] authorization required state=${checked.state} missing=${checked.missingScopes.join(',')}`);
      }
      this.reportedScopeProblem = key;
      return undefined;
    }
    this.reportedScopeProblem = undefined;
    if (this.credential.blocks(key, this.now())) return undefined;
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
      // A renewal that failed on the network also ends up here, so try again.
      this.credential.refuse(key, this.now());
      this.options.onIntakeState?.({ state: 'stalled', problem: 'credential' });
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
    maxAttempts = REQUEST_MAX_ATTEMPTS,
  ): Promise<Record<string, unknown>> {
    const bot = this.bot();
    const origin = larkHosts(normalizeBrand(bot.brand), bot.openApiBaseUrl).openApi;
    let response: PostJsonResult | undefined;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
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
        if (!transientNetworkError(error) || attempt === maxAttempts - 1) {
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
    const denied = response.status === 403 || DENIED_ERROR_CODES.has(providerCode);
    const messages = path.endsWith('/messages');
    if (response.status === 401 || AUTH_ERROR_CODES.has(providerCode) || (denied && !messages)) {
      this.credential.refuse(auth.credentialKey, this.now());
      throw new NativeGroupAuthStopped();
    }
    if (denied) throw new NativeGroupChatDenied();
    if (response.status === 429 || RATE_LIMIT_ERROR_CODES.has(providerCode)) {
      throw new NativeGroupRetryable('rate_limited');
    }
    if (response.status >= 500) {
      if (messages) throw new NativeGroupChatFailure();
      throw new NativeGroupRetryable('provider');
    }
    if (response.status < 200 || response.status >= 300 || body?.code !== 0 || !record(body.data)) {
      const pageToken = params.get('page_token');
      if (pageToken) throw new NativeGroupInvalidContinuation(pageToken);
      if (messages && response.status >= 400 && response.status < 500) {
        throw new NativeGroupChatFailure();
      }
      throw new NativeGroupRetryable('invalid_response');
    }
    if (messages) this.credential.accept();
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
      // Bot membership is checked before cursor registration or message reads,
      // not after a message reaches admission.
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

  private registerThreadHints(
    active: ActiveNativeGroupConfig,
    discoveredAtMs: number,
    excludedChatIds: ReadonlySet<string>,
  ): {
    hints: PersonalSubstituteNativeGroupThreadHint[];
    resolutionChats: NativeGroupChat[];
  } {
    const hints = (this.options.activeThreadHints?.() ?? []).filter(hint =>
      hint.chatId.startsWith('oc_') && /^om_[A-Za-z0-9_-]+$/.test(hint.rootMessageId)
      && Number.isSafeInteger(hint.activeAtMs) && hint.activeAtMs >= 0
      && discoveredAtMs <= hint.activeAtMs + this.threadActiveTtlMs
      && (!hint.threadId || isNativeTopicId(hint.threadId))
      && !excludedChatIds.has(hint.chatId));
    const metadata: NativeP2pChatMetadata[] = hints.flatMap(hint =>
      (hint.chatMode === 'group' || hint.chatMode === 'topic') && typeof hint.isExternal === 'boolean'
        ? [{
            chatId: hint.chatId,
            chatMode: hint.chatMode,
            isExternal: hint.isExternal,
            ...(hint.chatName ? { chatName: hint.chatName } : {}),
          }]
        : []);
    if (metadata.length > 0) {
      this.store.registerDiscoveredChats({
        larkAppId: this.options.larkAppId,
        ownerOpenId: active.owner.openId,
        chats: metadata,
        discoveredAtMs,
      });
    }
    const byChat = new Map<string, NativeP2pThreadDiscovery[]>();
    for (const hint of hints) {
      if (!hint.threadId || !this.store.chatMetadata(this.options.larkAppId, active.owner.openId, hint.chatId)?.chatMode) continue;
      const rows = byChat.get(hint.chatId) ?? [];
      rows.push({
        threadId: hint.threadId,
        rootMessageId: hint.rootMessageId,
        baselineAtMs: hint.activeAtMs,
        activeAtMs: hint.activeAtMs,
      });
      byChat.set(hint.chatId, rows);
    }
    for (const [chatId, threads] of byChat) {
      this.store.registerDiscoveredThreads({
        larkAppId: this.options.larkAppId,
        ownerOpenId: active.owner.openId,
        chatId,
        threads,
        maxThreadsPerChat: this.maxActiveThreadsPerChat,
      });
    }
    const resolutionChats = new Map<string, NativeGroupChat>();
    for (const hint of hints) {
      if (hint.threadId || this.store.hasThreadRoot(
        this.options.larkAppId, active.owner.openId, hint.chatId, hint.rootMessageId,
      )) continue;
      const chat = this.store.chatMetadata(this.options.larkAppId, active.owner.openId, hint.chatId);
      if (!chat?.chatMode) continue;
      resolutionChats.set(chat.chatId, {
        chatId: chat.chatId,
        chatMode: chat.chatMode,
        isExternal: chat.isExternal,
        ...(chat.chatName ? { chatName: chat.chatName } : {}),
      });
    }
    return { hints, resolutionChats: [...resolutionChats.values()] };
  }

  private inboundMessage(
    active: ActiveNativeGroupConfig,
    chat: NativeGroupChat,
    raw: Record<string, unknown>,
    thread?: NativeP2pThreadMetadata,
  ): { message: ImUserBridgeInboundMessage; ownerOutboundEcho: boolean; createdAtMs: number; messageId: string } | undefined {
    const messageId = nonEmptyString(raw.message_id);
    const createdAtMs = Number(raw.create_time);
    const body = record(raw.body);
    const content = body?.content;
    if (!messageId?.startsWith('om_') || !Number.isSafeInteger(createdAtMs) || createdAtMs < 0
        || typeof content !== 'string') return undefined;
    const rawRootMessageId = nonEmptyString(raw.root_id);
    const rawThreadId = nonEmptyString(raw.thread_id);
    if (thread && ((rawThreadId && rawThreadId !== thread.threadId)
        || (rawRootMessageId && thread.rootMessageId && rawRootMessageId !== thread.rootMessageId))) return undefined;
    const rootMessageId = rawRootMessageId ?? thread?.rootMessageId;
    const threadId = thread?.threadId ?? rawThreadId;
    const parentMessageId = nonEmptyString(raw.parent_id);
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
      ...(rootMessageId ? { root_id: rootMessageId } : {}),
      ...(parentMessageId ? { parent_id: parentMessageId } : {}),
      ...(threadId ? { thread_id: threadId } : {}),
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
        ...(threadId ? { threadId } : {}),
        ...(nonEmptyString(raw.upper_message_id) ? { forwarded: true } : {}),
        sender: { ...sender, isSelf: self },
        mentions,
        text,
        ...(messageType === 'post' ? { postContent: content } : {}),
        hasAttachments: (messageType !== 'text' && messageType !== 'post')
          || /["']tag["']\s*:\s*["'](?:img|file|media)["']/.test(content),
        createdAtMs,
      },
    };
  }

  private persistedOutcome(chatId: string, messageId: string): boolean {
    const dataDir = dirname(this.store.filename);
    const admitted = (this.options.hasPersistedAdmission ?? ((chat, message) =>
      hasNativeGroupAdmission(this.options.larkAppId, chat, message, dataDir)))(chatId, messageId);
    if (admitted) return true;
    return (this.options.hasPersistedSettlement ?? ((chat, message) =>
      hasNativeGroupSettlement(this.options.larkAppId, chat, message, dataDir)))(chatId, messageId);
  }

  private recordSettlement(chatId: string, messageId: string): void {
    (this.options.recordPersistedSettlement ?? ((chat, message) =>
      recordNativeGroupSettlement(this.options.larkAppId, chat, message, dirname(this.store.filename))))(chatId, messageId);
  }

  private async currentExclusions(signal: AbortSignal): Promise<ReadonlySet<string>> {
    // Only the Bot's presence counts: that is what decides who receives the
    // messages. A session left open in a group says nothing about it, and the
    // substitute always runs in a session of its own beside ordinary ones.
    return this.membership.snapshot(signal);
  }

  private async chatExcluded(active: ActiveNativeGroupConfig, chatId: string, signal: AbortSignal): Promise<boolean> {
    // Bot membership can change while discovery or a previous delivery is
    // awaiting. Re-read it before every durable claim so a newly excluded chat
    // is deferred, never settled.
    this.reconcile();
    if (signal.aborted || this.active !== active) return true;
    const excluded = await this.currentExclusions(signal);
    return signal.aborted || excluded.has(chatId);
  }

  private discoverThread(
    active: ActiveNativeGroupConfig,
    chat: NativeGroupChat,
    raw: Record<string, unknown>,
    converted: NonNullable<ReturnType<PersonalSubstituteNativeGroupPoller['inboundMessage']>>,
    hints: readonly PersonalSubstituteNativeGroupThreadHint[],
    chatBaselineAtMs: number,
  ): void {
    const topic = messageTopic(raw);
    if (!topic) return;
    const { threadId, rootMessageId } = topic;
    const hint = hints.find(candidate => candidate.chatId === chat.chatId
      && (candidate.threadId === threadId || candidate.rootMessageId === rootMessageId));
    const resolvedRootMessageId = rootMessageId ?? hint?.rootMessageId;
    this.store.registerDiscoveredThreads({
      larkAppId: this.options.larkAppId,
      ownerOpenId: active.owner.openId,
      chatId: chat.chatId,
      threads: [{
        threadId,
        ...(resolvedRootMessageId ? { rootMessageId: resolvedRootMessageId } : {}),
        // Start at the chat's own position, not at the observation time: the
        // reply that opened this topic was posted before we could see it. What
        // the topic held before that position is history and is never replayed.
        // A Session hint may move the FIRST baseline further back to its last
        // durable activity, preserving immediate post-answer followups.
        baselineAtMs: Math.min(hint?.activeAtMs ?? chatBaselineAtMs, chatBaselineAtMs),
        activeAtMs: Math.max(converted.createdAtMs, hint?.activeAtMs ?? 0),
      }],
      maxThreadsPerChat: this.maxActiveThreadsPerChat,
    });
  }

  /** Hand a claimed message to admission and record its conclusive outcome. That
   * comes before healing the JSON cursor: a crash between the two writes leaves
   * pending proof and replays only the SQLite settlement check, never the
   * business handler. */
  private async deliverClaimed(
    active: ActiveNativeGroupConfig,
    chat: NativeGroupChat,
    converted: NonNullable<ReturnType<PersonalSubstituteNativeGroupPoller['inboundMessage']>>,
    signal: AbortSignal,
  ): Promise<void> {
    const { messageId, message } = converted;
    try {
      // Owner user messages reach the echo/presence/pause admission gate.
      // Plain owner speech stays observation-only; an explicit configured
      // prefix (with the target mention) is allowed to execute, matching
      // the WS group and native P2P legs. Bot messages are still settled
      // locally with zero daemon/LLM work.
      if (message.sender.senderType === 'user') {
        await boundedDelivery(() => this.options.deliver(message, {
          nativeGroup: true,
          self: {
            openId: active.owner.openId,
            ...(active.owner.userId ? { userId: active.owner.userId } : {}),
            ...(active.owner.unionId ? { unionId: active.owner.unionId } : {}),
            ...(active.owner.name ? { name: active.owner.name } : {}),
          },
          ownerOutboundEcho: converted.ownerOutboundEcho,
          ...(message.hasAttachments ? { unsupported: true as const } : {}),
        }), signal, this.options.deliveryTimeoutMs);
        this.options.onIntakeState?.({ state: 'working' });
      }
    } catch (error) {
      // A post-admission cleanup failure is not a pre-ingress rejection.
      // The durable FIFO/opening write owns the turn; only heal the cursor.
      if (!this.persistedOutcome(chat.chatId, messageId)) {
        if (signal.aborted || !this.failingDeliveries.giveUp({
          messageId, eventId: message.eventId,
          ...(chat.chatName ? { chatName: chat.chatName } : {}),
          reason: error instanceof Error ? error.message : String(error),
        }, this.now())) throw new NativeGroupDeliveryFailure();
      }
    }
    this.recordSettlement(chat.chatId, messageId);
  }

  private async readChat(
    active: ActiveNativeGroupConfig,
    auth: { token: string; credentialKey: string },
    chat: NativeGroupChat,
    threadHints: readonly PersonalSubstituteNativeGroupThreadHint[],
    signal: AbortSignal,
  ): Promise<number> {
    let cursor = this.store.cursor(this.options.larkAppId, active.owner.openId, chat.chatId);
    if (!cursor) throw new Error('native_group_chat_not_initialized');
    const threadBaselineAtMs = this.lookback.baselineAtMs(chat.chatId) ?? cursor.topicBaselineMs;
    let activity = 0;
    let pageToken = cursor.continuation?.pageToken;
    // A page-token chain is one immutable query. Never recompute start_time as
    // messages settle, including after a daemon restart.
    const readFromMs = nativeReadPositionMs(cursor.watermarkMs, this.now());
    // An interrupted delivery is finished whatever its age.
    const startTimeSec = cursor.continuation?.startTimeSec
      ?? Math.floor((cursor.pendingMessageIds.size > 0 ? cursor.watermarkMs : readFromMs) / 1_000);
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
        if (!raw || (nonEmptyString(raw.chat_id) && raw.chat_id !== chat.chatId)) continue;
        if (raw.deleted === true) {
          const messageId = nonEmptyString(raw.message_id);
          if (!messageId || !cursor!.pendingMessageIds.has(messageId)) continue;
          // Recalled while its delivery was interrupted: there is nothing left to
          // finish, and waiting for it would keep the chat at this position.
          this.recordSettlement(chat.chatId, messageId);
          this.store.settleMessage(this.options.larkAppId, active.owner.openId, chat.chatId,
            messageId, messageCreatedAtMs(raw) ?? cursor!.watermarkMs, { holdTopicBaseline: true });
          cursor = this.store.cursor(this.options.larkAppId, active.owner.openId, chat.chatId)!;
          continue;
        }
        const converted = this.inboundMessage(active, chat, raw);
        if (!converted) continue;
        this.discoverThread(active, chat, raw, converted, threadHints, threadBaselineAtMs);
        if (cursor!.settledMessageIds.has(converted.messageId)) continue;
        const alreadyPending = cursor!.pendingMessageIds.has(converted.messageId);
        // A pending message may be older than a later watermark in the same
        // interrupted page. Only that durable pending marker bypasses this filter.
        if (converted.createdAtMs < Math.max(cursor!.watermarkMs, readFromMs) && !alreadyPending) continue;
        if (await this.chatExcluded(active, chat.chatId, signal)) throw new NativeGroupChatExcluded();
        // Durable admission/settlement is authoritative for every candidate,
        // not only a pending marker: capacity eviction may have removed that
        // marker and its settled ledger before an already-handled chat returns.
        if (this.persistedOutcome(chat.chatId, converted.messageId)) {
          this.store.settleMessage(
            this.options.larkAppId, active.owner.openId, chat.chatId,
            converted.messageId, converted.createdAtMs, { holdTopicBaseline: true },
          );
        } else {
          this.store.claimMessage(
            this.options.larkAppId, active.owner.openId, chat.chatId, converted.messageId,
          );
          await this.deliverClaimed(active, chat, converted, signal);
          this.store.settleMessage(
            this.options.larkAppId, active.owner.openId, chat.chatId,
            converted.messageId, converted.createdAtMs, { holdTopicBaseline: true },
          );
        }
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
      const skipAhead = !!next && cursor.pendingMessageIds.size === 0
        && nativePageIsBehind(data.items, cursor.watermarkMs, this.now());
      this.store.commitPage({
        larkAppId: this.options.larkAppId,
        ownerOpenId: active.owner.openId,
        chatId: chat.chatId,
        ...(pageToken ? { requestPageToken: pageToken } : {}),
        ...(next && !skipAhead ? { nextPageToken: next } : {}),
        startTimeSec,
      });
      if (skipAhead) return activity + 1;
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
    container: NativeP2pActiveThread,
    observedAtMs: number,
    signal: AbortSignal,
  ): Promise<number> {
    const chatMode = container.chat.chatMode;
    if (!chatMode) return 0;
    const chat: NativeGroupChat = {
      chatId: container.chat.chatId,
      chatMode,
      isExternal: container.chat.isExternal,
      ...(container.chat.chatName ? { chatName: container.chat.chatName } : {}),
    };
    const { threadId } = container.thread;
    let cursor = this.store.threadCursor(this.options.larkAppId, active.owner.openId, chat.chatId, threadId);
    if (!cursor) throw new Error('native_group_thread_not_initialized');
    let activity = 0;
    let pageToken = cursor.continuation?.pageToken;
    const readFromMs = nativeReadPositionMs(cursor.watermarkMs, this.now());
    // An interrupted delivery is finished whatever its age.
    const startTimeSec = cursor.continuation?.startTimeSec
      ?? Math.floor((cursor.pendingMessageIds.size > 0 ? cursor.watermarkMs : readFromMs) / 1_000);
    const visited = new Set<string>();
    for (let page = 0; page < MAX_MESSAGE_PAGES_PER_CHAT; page += 1) {
      const params = new URLSearchParams({
        container_id_type: 'thread',
        container_id: threadId,
        start_time: String(startTimeSec),
        sort_type: 'ByCreateTimeAsc',
        page_size: String(THREAD_PAGE_SIZE),
        with_sender_name: 'true',
        ...(pageToken ? { page_token: pageToken } : {}),
      });
      let data: Record<string, unknown>;
      try {
        data = await this.request(auth, '/open-apis/im/v1/messages', params, signal);
        if (!Array.isArray(data.items)) throw new NativeGroupChatFailure();
      } catch (error) {
        if (error instanceof NativeGroupInvalidContinuation) {
          this.store.clearThreadContinuation(
            this.options.larkAppId, active.owner.openId, chat.chatId, threadId, error.pageToken,
          );
          return activity;
        }
        if (error instanceof NativeGroupRetryable
            && (error.kind === 'invalid_response' || error.kind === 'network' || error.kind === 'provider')) {
          throw new NativeGroupChatFailure();
        }
        throw error;
      }
      for (const value of data.items) {
        if (signal.aborted) throw new Error('native_group_iteration_aborted');
        const raw = record(value);
        if (!raw || (nonEmptyString(raw.chat_id) && raw.chat_id !== chat.chatId)) continue;
        if (raw.deleted === true) {
          const messageId = nonEmptyString(raw.message_id);
          if (!messageId || !cursor!.pendingMessageIds.has(messageId)) continue;
          // As for a chat: an interrupted delivery ends with its message.
          this.recordSettlement(chat.chatId, messageId);
          this.store.settleThreadMessage(this.options.larkAppId, active.owner.openId, chat.chatId, threadId,
            messageId, messageCreatedAtMs(raw) ?? cursor!.watermarkMs);
          cursor = this.store.threadCursor(this.options.larkAppId, active.owner.openId, chat.chatId, threadId)!;
          continue;
        }
        const converted = this.inboundMessage(active, chat, raw, container.thread);
        if (!converted || cursor!.settledMessageIds.has(converted.messageId)) continue;
        const alreadyPending = cursor!.pendingMessageIds.has(converted.messageId);
        if (converted.createdAtMs < Math.max(cursor!.watermarkMs, readFromMs) && !alreadyPending) continue;
        if (await this.chatExcluded(active, chat.chatId, signal)) throw new NativeGroupChatExcluded();
        if (this.persistedOutcome(chat.chatId, converted.messageId)) {
          this.store.settleThreadMessage(
            this.options.larkAppId, active.owner.openId, chat.chatId, threadId,
            converted.messageId, converted.createdAtMs,
          );
        } else {
          this.store.claimThreadMessage(
            this.options.larkAppId, active.owner.openId, chat.chatId, threadId, converted.messageId,
          );
          await this.deliverClaimed(active, chat, converted, signal);
          this.store.settleThreadMessage(
            this.options.larkAppId, active.owner.openId, chat.chatId, threadId,
            converted.messageId, converted.createdAtMs,
          );
        }
        cursor = this.store.threadCursor(this.options.larkAppId, active.owner.openId, chat.chatId, threadId);
        if (!cursor) throw new Error('native_group_thread_not_initialized');
        activity += 1;
      }
      const next = data.has_more === true ? nonEmptyString(data.page_token) : undefined;
      if (data.has_more === true && (!next || next === pageToken || visited.has(next))) {
        if (pageToken) {
          this.store.clearThreadContinuation(
            this.options.larkAppId, active.owner.openId, chat.chatId, threadId, pageToken,
          );
          return activity;
        }
        throw new NativeGroupChatFailure();
      }
      this.store.commitThreadPage({
        larkAppId: this.options.larkAppId,
        ownerOpenId: active.owner.openId,
        chatId: chat.chatId,
        threadId,
        ...(pageToken ? { requestPageToken: pageToken } : {}),
        ...(next ? { nextPageToken: next } : {}),
        startTimeSec,
        polledAtMs: observedAtMs,
      });
      cursor = this.store.threadCursor(this.options.larkAppId, active.owner.openId, chat.chatId, threadId);
      if (!cursor) throw new Error('native_group_thread_not_initialized');
      // The reply a lookback found can be many pages away from the topic's root.
      // A durable continuation carries the same urgency across a restart, when
      // the in-memory awaited marker and its original lookback root may be gone.
      const key = `${chat.chatId}:${threadId}`;
      if (next && (container.interrupted || this.awaitedThreads.has(key))) activity += 1;
      if (!next) { this.awaitedThreads.delete(key); break; }
      visited.add(next);
      pageToken = next;
    }
    return activity;
  }

  private noteChatFailure(chatId: string): void {
    const count = (this.chatRetries.get(chatId)?.count ?? 0) + 1;
    this.chatRetries.set(chatId, { count, retryAt: this.failureRetryAt(count) });
    if (count === 1 || count % 10 === 0) {
      this.log.warn(`[personal-substitute-native-group:${this.options.larkAppId}] isolated chat failure count=${count}`);
    }
  }

  private failureRetryAt(count: number): number {
    const exponential = Math.min(this.maxErrorBackoffMs,
      this.minIntervalMs * 2 ** Math.min(count - 1, 10));
    const jitter = 0.5 + Math.min(1, Math.max(0, this.random())) * 0.5;
    return this.now() + Math.max(1, Math.floor(exponential * jitter));
  }

  private noteThreadFailure(key: string): void {
    const count = (this.threadRetries.get(key)?.count ?? 0) + 1;
    this.threadRetries.set(key, { count, retryAt: this.failureRetryAt(count) });
    if (count === 1 || count % 10 === 0) {
      this.log.warn(`[personal-substitute-native-group:${this.options.larkAppId}] isolated thread failure count=${count}`);
    }
  }

  private async readActiveThreads(
    active: ActiveNativeGroupConfig,
    auth: { token: string; credentialKey: string },
    excludedChatIds: ReadonlySet<string>,
    observedAtMs: number,
    signal: AbortSignal,
  ): Promise<number> {
    const candidates = this.store.listActiveThreads(
      this.options.larkAppId,
      active.owner.openId,
      observedAtMs,
      this.threadActiveTtlMs,
      this.maxActiveThreadsPerChat,
    ).filter(container => {
      const chatId = container.chat.chatId;
      if (!container.chat.chatMode || excludedChatIds.has(chatId)) return false;
      const retry = this.threadRetries.get(`${chatId}:${container.thread.threadId}`);
      return !retry || retry.retryAt <= observedAtMs;
    }).sort((left, right) => {
      if (left.interrupted !== right.interrupted) return left.interrupted ? -1 : 1;
      const polled = (left.lastPolledAtMs ?? -1) - (right.lastPolledAtMs ?? -1);
      return polled || right.lastActiveAtMs - left.lastActiveAtMs;
    }).slice(0, this.maxThreadsPerIteration);
    let activity = 0;
    for (const container of candidates) {
      if (signal.aborted) break;
      const key = `${container.chat.chatId}:${container.thread.threadId}`;
      try {
        const read = await this.readThread(active, auth, container, observedAtMs, signal);
        if (read > 0) this.lookback.noteRead(container.chat.chatId);
        activity += read;
        this.threadRetries.delete(key);
      } catch (error) {
        if (error instanceof NativeGroupChatExcluded) continue;
        if (error instanceof NativeGroupChatFailure || nativeGroupChatConflict(error)) {
          this.noteThreadFailure(key);
          continue;
        }
        throw error;
      }
    }
    return activity;
  }

  /** One newest-first message page for a lookback. Anything but an authorization
   * or rate-limit problem stays confined to the chat or topic it came from. The
   * lookback has its own retries, so a request is not repeated here. */
  private async newestMessagePage(
    auth: { token: string; credentialKey: string },
    container: { type: 'chat' | 'thread'; id: string; chatId: string },
    signal: AbortSignal,
    pageToken?: string,
  ): Promise<{ rows: Record<string, unknown>[]; hasMore: boolean; nextPageToken?: string }> {
    try {
      const data = await this.request(auth, '/open-apis/im/v1/messages', new URLSearchParams({
        container_id_type: container.type,
        container_id: container.id,
        sort_type: 'ByCreateTimeDesc',
        page_size: String(LOOKBACK_PAGE_SIZE),
        ...(pageToken ? { page_token: pageToken } : {}),
      }), signal, 1);
      if (!Array.isArray(data.items)) throw new NativeGroupChatFailure();
      const rows = data.items.flatMap(value => {
        const raw = record(value);
        const chatId = nonEmptyString(raw?.chat_id);
        return raw && (!chatId || chatId === container.chatId) ? [raw] : [];
      });
      return {
        rows,
        hasMore: data.has_more === true,
        ...(data.has_more === true ? { nextPageToken: nonEmptyString(data.page_token) } : {}),
      };
    } catch (error) {
      if (error instanceof NativeGroupRetryable && error.kind !== 'rate_limited') throw new NativeGroupChatFailure();
      throw error;
    }
  }

  /** Find topics opened or continued on top-level messages that the incremental
   * chat read has already passed. This only registers topic cursors; the next
   * round reads and delivers through the ordinary topic path, with its claims,
   * settlements and exclusion checks. */
  private async lookBackForThreads(
    active: ActiveNativeGroupConfig,
    auth: { token: string; credentialKey: string },
    observedAtMs: number,
    signal: AbortSignal,
  ): Promise<number> {
    const excludedChatIds = await this.currentExclusions(signal);
    if (signal.aborted) return 0;
    this.lookback.retain(chatId => !excludedChatIds.has(chatId));
    const activeThreads = () => this.store.listActiveThreads(
      this.options.larkAppId, active.owner.openId, observedAtMs, this.threadActiveTtlMs, this.maxActiveThreadsPerChat,
    );
    // A chat keeps a bounded set of topic cursors. Never let a new one push out
    // another that still has unread replies; it waits in the queue instead.
    const unread = new Map<string, number>();
    for (const entry of activeThreads()) {
      if (!entry.interrupted && (entry.lastPolledAtMs ?? -1) >= entry.lastActiveAtMs) continue;
      unread.set(entry.chat.chatId, (unread.get(entry.chat.chatId) ?? 0) + 1);
    }
    const hasRoom = (chatId: string): boolean => (unread.get(chatId) ?? 0) < this.maxActiveThreadsPerChat;
    const startedAtMs = this.now();
    const outOfTime = () => this.now() - startedAtMs >= LOOKBACK_TIME_LIMIT_MS;
    const due = this.lookback.takeDueChats(observedAtMs, MAX_LOOKBACKS_PER_ITERATION,
      chatId => (this.chatRetries.get(chatId)?.retryAt ?? 0) <= observedAtMs, hasRoom);
    for (const chatId of due) {
      if (outOfTime()) break;
      const cursor = this.store.cursor(this.options.larkAppId, active.owner.openId, chatId);
      if (!cursor) { this.lookback.forget(chatId); continue; }
      let rows: Record<string, unknown>[];
      try {
        ({ rows } = await this.newestMessagePage(auth, { type: 'chat', id: chatId, chatId }, signal));
      } catch (error) {
        if (!(error instanceof NativeGroupChatFailure)) throw error;
        this.lookback.noteListFailed(chatId, count => this.failureRetryAt(count));
        continue;
      }
      const roots = rows.flatMap((raw): NativeGroupLookbackRoot[] => {
        const topic = raw.deleted === true ? undefined : messageTopic(raw);
        const createdAtMs = messageCreatedAtMs(raw);
        return topic && createdAtMs !== undefined ? [{ ...topic, createdAtMs }] : [];
      });
      this.lookback.noteListed(chatId, {
        now: observedAtMs,
        watermarkMs: nativeReadPositionMs(cursor.watermarkMs, observedAtMs),
        roots,
        polled: new Set(activeThreads().filter(entry => entry.chat.chatId === chatId).map(entry => entry.thread.threadId)),
        backingOff: threadId => (this.threadRetries.get(`${chatId}:${threadId}`)?.retryAt ?? 0) > observedAtMs,
      });
    }

    let requests = 0;
    let found = 0;
    const requestMore = (): boolean => {
      if (requests >= MAX_LOOKBACK_PROBES_PER_ITERATION || outOfTime()) return false;
      if (!this.lookback.takeRequest(observedAtMs)) return false;
      requests += 1;
      return true;
    };
    while (requests < MAX_LOOKBACK_PROBES_PER_ITERATION && !outOfTime()) {
      const probe = this.lookback.takeProbe(observedAtMs, hasRoom);
      if (!probe) break;
      requests += 1;
      try {
        if (!await this.probeThread(active, auth, probe, observedAtMs, signal, requestMore)) continue;
        found += 1;
        unread.set(probe.chatId, (unread.get(probe.chatId) ?? 0) + 1);
      } catch (error) {
        if (error instanceof NativeGroupInvalidContinuation) {
          // Only this in-memory descending chain is unusable. Keep the durable
          // baseline, back off the topic, and rebuild from the newest page.
          this.noteThreadFailure(`${probe.chatId}:${probe.threadId}`);
          this.lookback.noteProbeFailed(probe, { restartFromFirstPage: true });
          continue;
        }
        if (!(error instanceof NativeGroupChatFailure) && !nativeGroupChatConflict(error)) throw error;
        this.noteThreadFailure(`${probe.chatId}:${probe.threadId}`);
        this.lookback.noteProbeFailed(probe);
      }
    }
    this.store.advanceTopicBaselines(this.options.larkAppId, active.owner.openId, this.lookback.takeProgress());
    // Stay at the fast cadence while a rise is unexplained, but never because of
    // a queue that could not move.
    return found || (requests > 0 && this.lookback.hasUrgentBacklog() ? 1 : 0);
  }

  /** Register the topic if any examined row is unhandled. A no-find advances the
   * baseline only after descending pages reach that baseline or the thread end. */
  private async probeThread(
    active: ActiveNativeGroupConfig,
    auth: { token: string; credentialKey: string },
    probe: NativeGroupLookbackProbe,
    observedAtMs: number,
    signal: AbortSignal,
    requestMore: () => boolean,
  ): Promise<boolean> {
    const { chatId, threadId } = probe;
    const chatCursor = this.store.cursor(this.options.larkAppId, active.owner.openId, chatId);
    const metadata = this.store.chatMetadata(this.options.larkAppId, active.owner.openId, chatId);
    if (!chatCursor || !metadata?.chatMode) { this.lookback.forget(chatId); return false; }
    const chat: NativeGroupChat = { ...metadata, chatMode: metadata.chatMode };
    const watermarkMs = nativeReadPositionMs(chatCursor.watermarkMs, observedAtMs);
    const cursor = this.store.threadCursor(this.options.larkAppId, active.owner.openId, chatId, threadId);
    // A cursor left dormant by an earlier run can be far behind the chat. Replies
    // in between are history, not a reason to wake the topic up.
    const floorAtMs = nativeReadPositionMs(Math.max(cursor?.watermarkMs ?? 0, probe.baselineAtMs), observedAtMs);
    let newestAtMs = 0;
    let found = false;
    let coveredBaseline = false;
    let pageToken = probe.pageToken;
    const visited = new Set(probe.visitedPageTokens ?? []);
    for (;;) {
      // Judge a row exactly as the topic read will. Counting one it skips would
      // re-register the topic forever without ever settling anything.
      const page = await this.newestMessagePage(
        auth, { type: 'thread', id: threadId, chatId }, signal, pageToken,
      );
      for (const raw of page.rows) {
        const rawCreatedAtMs = messageCreatedAtMs(raw);
        // Descending order makes every later page older still. Equality is not
        // enough: another unexamined row can share the inclusive floor second.
        if (rawCreatedAtMs !== undefined && rawCreatedAtMs < floorAtMs) coveredBaseline = true;
        const converted = raw.deleted === true ? undefined : this.inboundMessage(active, chat, raw, probe);
        if (!converted) continue;
        const { messageId, createdAtMs } = converted;
        newestAtMs = Math.max(newestAtMs, createdAtMs);
        found ||= createdAtMs >= floorAtMs && !cursor?.settledMessageIds.has(messageId)
          && !this.persistedOutcome(chatId, messageId);
      }
      if (!page.hasMore) coveredBaseline = true;
      // A find needs no further proof: registration keeps the old baseline and
      // the ordinary ascending reader owns complete delivery and settlement.
      if (found || coveredBaseline) break;
      const next = page.nextPageToken;
      if (!next) throw new NativeGroupChatFailure();
      // Tokens that repeat or never end make this chain useless; begin a new one.
      if (visited.has(next) || visited.size + 1 >= MAX_PAGES_PER_PROBE) throw new NativeGroupInvalidContinuation(next);
      visited.add(next);
      this.lookback.noteProbeContinuation(probe, next, [...visited], watermarkMs);
      // Every additional page consumes the same token, per-round and time budget
      // as an initial probe. Without budget this probe stays queued and incomplete.
      if (!requestMore()) break;
      pageToken = next;
    }
    if (found) {
      this.awaitedThreads.add(`${chatId}:${threadId}`);
      // An existing cursor keeps its watermark and ledger; only its activity moves.
      this.store.registerDiscoveredThreads({
        larkAppId: this.options.larkAppId,
        ownerOpenId: active.owner.openId,
        chatId,
        threads: [{
          threadId,
          ...(probe.rootMessageId ? { rootMessageId: probe.rootMessageId } : {}),
          baselineAtMs: probe.baselineAtMs,
          activeAtMs: Math.max(observedAtMs, newestAtMs),
        }],
        maxThreadsPerChat: this.maxActiveThreadsPerChat,
      });
    }
    this.threadRetries.delete(`${chatId}:${threadId}`);
    this.lookback.noteProbed(probe, {
      now: observedAtMs, watermarkMs, newestAtMs, found, coveredBaseline,
    });
    return found;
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
    }
    if (!ready && cached?.ready !== false) {
      this.log.warn(`[personal-substitute-native-group:${this.options.larkAppId}] sending as the owner is not ready; polling paused`);
    }
    this.deliveryReadiness = { ownerKey, checkedAtMs: this.now(), ready };
    return ready;
  }

  private async iteration(active: ActiveNativeGroupConfig, signal: AbortSignal): Promise<number> {
    const roundStartedAtMs = this.now();
    const auth = await this.authorize(active, signal);
    if (!auth || signal.aborted) return 0;
    const canDeliver = await this.centralDeliveryReady(active, signal);
    if (signal.aborted) return 0;
    if (!canDeliver) {
      this.options.onIntakeState?.({ state: 'stalled', problem: 'delivery_unavailable' });
      return 0;
    }
    // Authorization precedes first baseline creation: enabling while still
    // unauthorized must not make the later first authorized round replay a gap.
    this.store.ensureOwner(this.options.larkAppId, active.owner.openId, active.epoch, this.now());
    const excludedChatIds = await this.currentExclusions(signal);
    if (signal.aborted) return 0;
    const discovered = await this.discoverChats(active, auth, roundStartedAtMs, excludedChatIds, signal);
    // Discovery itself can yield while Bot membership changes. Revalidate
    // before any chat is scheduled.
    this.reconcile();
    if (signal.aborted || this.active !== active) return 0;
    const liveExcludedChatIds = await this.currentExclusions(signal);
    const { hints: threadHints, resolutionChats } = this.registerThreadHints(
      active, roundStartedAtMs, liveExcludedChatIds,
    );
    const activeWindow = discovered.filter(chat => !liveExcludedChatIds.has(chat.chatId));
    const currentRanks = new Map(activeWindow.map((chat, rank) => [chat.chatId, rank]));
    const rankChanged = currentRanks.size !== this.previousActiveRanks.size
      || [...currentRanks].some(([chatId, rank]) => this.previousActiveRanks.get(chatId) !== rank)
      || [...this.previousActiveRanks.keys()].some(chatId => !currentRanks.has(chatId));
    const interrupted = [
      ...this.store.listInterruptedChats(this.options.larkAppId, active.owner.openId)
        .filter((chat): chat is NativeGroupChat => !liveExcludedChatIds.has(chat.chatId) && chat.chatMode !== undefined),
      // A root-only local Session may be the only remaining evidence of an
      // active thread. Schedule a bounded chat read to resolve omt_ even when
      // this chat is absent from the provider's active-first discovery page.
      ...resolutionChats,
    ];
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
    this.lookback.observe(activeWindow.map(chat => chat.chatId), chatId =>
      this.store.cursor(this.options.larkAppId, active.owner.openId, chatId)?.topicBaselineMs);
    let activity = rankChanged ? 1 : 0;
    if (activeWindow.length === 0) {
      this.credential.accept();
      this.roundVerdict = 'ok';
    }
    // One chat that refuses is its own problem; all of them mean nobody is heard.
    // With every chat backing off a round says nothing either way.
    const unreadable = (problem: 'credential' | 'provider') => {
      if (this.roundVerdict !== 'ok') this.roundVerdict = (this.roundVerdict ?? problem) === problem ? problem : 'provider';
    };
    for (const chat of selected) {
      if (signal.aborted) break;
      try {
        const read = await this.readChat(active, auth, chat, threadHints, signal);
        this.roundVerdict = 'ok';
        if (read > 0) this.lookback.noteRead(chat.chatId);
        activity += read;
        this.chatRetries.delete(chat.chatId);
      } catch (error) {
        if (error instanceof NativeGroupChatExcluded) continue;
        if (error instanceof NativeGroupChatFailure || nativeGroupChatConflict(error)) {
          // A deterministic id conflict is isolated to this chat. Uncertain
          // SQLite busy/corruption errors still abort the whole round fail-closed.
          this.noteChatFailure(chat.chatId);
          if (error instanceof NativeGroupDeliveryFailure) this.roundVerdict = 'ok';
          else unreadable(error instanceof NativeGroupChatDenied ? 'credential' : 'provider');
          continue;
        }
        throw error;
      }
    }
    activity += await this.readActiveThreads(active, auth, liveExcludedChatIds, roundStartedAtMs, signal);
    if (signal.aborted) return activity;
    activity += await this.lookBackForThreads(active, auth, roundStartedAtMs, signal);
    return activity;
  }

  private async run(stopSignal: AbortSignal): Promise<void> {
    let failures = 0;
    let idleIntervalMs = this.minIntervalMs;
    while (!stopSignal.aborted) {
      this.reconcile();
      const active = this.active;
      if (!active) {
        if (this.configKey === '') this.options.onIntakeState?.({ state: 'off' });
        await this.delay(this.minIntervalMs, stopSignal);
        continue;
      }
      const generation = this.generation;
      const iteration = new AbortController();
      this.iterationController = iteration;
      const onStop = () => iteration.abort();
      stopSignal.addEventListener('abort', onStop, { once: true });
      this.options.onIntakeState?.({ state: 'working' });
      this.roundVerdict = undefined;
      try {
        const activity = await this.iteration(active, iteration.signal);
        if (iteration.signal.aborted || stopSignal.aborted || generation !== this.generation) continue;
        if (this.roundVerdict) this.options.onIntakeState?.(this.roundVerdict === 'ok'
          ? { state: 'ok' } : { state: 'stalled', problem: this.roundVerdict });
        failures = 0;
        idleIntervalMs = activity > 0
          ? this.minIntervalMs
          : Math.min(this.maxIntervalMs, idleIntervalMs * 2);
        await this.delay(idleIntervalMs, iteration.signal);
      } catch (error) {
        if (iteration.signal.aborted || stopSignal.aborted || generation !== this.generation) continue;
        if (error instanceof NativeGroupAuthStopped) {
          this.options.onIntakeState?.({ state: 'stalled', problem: 'credential' });
          this.log.warn(`[personal-substitute-native-group:${this.options.larkAppId}] provider revoked or rejected authorization; polling pauses before it tries again`);
          continue;
        }
        this.options.onIntakeState?.({ state: 'stalled', problem: 'provider' });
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
