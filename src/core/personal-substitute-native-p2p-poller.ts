import { dirname } from 'node:path';
import { getBot, type SubstituteTarget } from '../bot-registry.js';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { getJson, postJson, type PostJsonResult } from '../platform/platform-http.js';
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
import { isNativeTopicId } from './native-topic-id.js';
import { NativeGroupThreadLookback } from './personal-substitute-native-group-lookback.js';
import {
  boundedDelivery,
  CHAT_DELIVERY_GIVE_UP_MS,
  CredentialBackoff,
  FailingDeliveries,
  type PersonalSubstituteIntakeState,
  type PersonalSubstituteUnansweredQuestion,
} from './personal-substitute-intake-health.js';
import { isPersonalSubstituteOwnerMessage, isPersonalSubstituteOwnerOutboundEcho } from '../services/personal-substitute-state-store.js';
import { nativePageIsBehind, nativeReadPositionMs, PersonalSubstituteNativeP2pStore, type NativeP2pChatMetadata, type NativeP2pThread } from '../services/personal-substitute-native-p2p-store.js';
import {
  hasNativeP2pAdmission,
  hasNativeP2pSettlement,
  recordNativeP2pSettlement,
} from '../services/session-store.js';
import type { OwnerBotUserBot } from './owner-bot-user-send.js';
import { evaluateNativeOwnerSendGate } from './native-owner-send-policy.js';
import { matchPersonalSubstitutePrefix, resolveNativePersonalSubstituteSenderOpenId, type EffectiveSubstituteMode } from './personal-substitute-runtime.js';
import {
  effectivePersonalSubstituteSceneTriggerPrefixes,
  personalSubstituteNativeP2pActive,
  personalSubstituteNativeP2pOwner,
  personalSubstituteNativeP2pOwnerTransport,
} from './personal-substitute-config.js';
import type {
  ImUserBridgeInboundIdentity,
  ImUserBridgeInboundMessage,
  ImUserBridgeQuotedMessageContext,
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
const MAX_THREADS_PER_ITERATION = 4;
const MAX_LOOKBACKS_PER_ITERATION = 2;
const MAX_LOOKBACK_PROBES_PER_ITERATION = 8;
/** A slow provider must not turn the lookback into a delay for ordinary reads. */
const LOOKBACK_TIME_LIMIT_MS = 10_000;
const CHAT_PAGE_SIZE = 50;
const REQUEST_MAX_ATTEMPTS = 3;
const REQUEST_RETRY_BASE_MS = 200;
const RESPONSE_MAX_BYTES = 2 * 1024 * 1024;
const MAX_QUOTED_MESSAGE_TEXT_CODE_POINTS = 8_000;
const DEFAULT_QUOTE_DETAIL_READ_LIMIT = 4;
/** These refuse the credential itself. */
const AUTH_ERROR_CODES = new Set([401, 99991672, 99991677, 99991679]);
/** These refuse one resource: when a chat's messages are requested, that chat. */
const DENIED_ERROR_CODES = new Set([403, 230027]);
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

type NativeP2pChat = NativeP2pChatMetadata;
type ConvertedMessage = {
  message: ImUserBridgeInboundMessage;
  ownerOutboundEcho: boolean;
  createdAtMs: number;
  messageId: string;
};

function chatMetadata(item: Record<string, unknown>): NativeP2pChat | undefined {
  const chatId = item.chat_id;
  if (item.chat_mode !== 'p2p' || typeof chatId !== 'string' || !/^oc_[\w-]{1,157}$/.test(chatId)
      || typeof item.external !== 'boolean' || item.p2p_target_type === 'bot') return;
  // owner_id is not the other participant. Missing proof can never identify a
  // self-chat or authorize a colleague, even when the sender looks familiar.
  const peer = item.p2p_target_id;
  return {
    chatId, isExternal: item.external,
    ...(item.p2p_target_type === 'user' && typeof peer === 'string' && /^ou_[\w-]{1,125}$/.test(peer)
      ? { peerType: 'user', peerOpenId: peer } : {}),
    ...(nonEmptyString(item.name) ? { chatName: nonEmptyString(item.name) } : {}),
  };
}

/** Conflicting rows cannot serve as proof, including across discovery pages. */
function readChatMetadata(items: unknown[], seen = new Map<string, NativeP2pChat>(), blocked = new Set<string>()) {
  const chats: NativeP2pChat[] = [];
  for (const raw of items) {
    const item = record(raw);
    const chat = item && chatMetadata(item);
    if (!chat) {
      if (typeof item?.chat_id === 'string' && item.chat_id.startsWith('oc_')) blocked.add(item.chat_id);
      continue;
    }
    const previous = seen.get(chat.chatId);
    if (previous) {
      if (previous.peerOpenId !== chat.peerOpenId || previous.isExternal !== chat.isExternal) blocked.add(chat.chatId);
      continue;
    }
    seen.set(chat.chatId, chat);
    chats.push(chat);
  }
  return chats.filter(chat => !blocked.has(chat.chatId));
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
  /** How reading is going, after every round that could tell. */
  onIntakeState?(state: PersonalSubstituteIntakeState): void;
  /** A question was skipped because handling it kept failing. */
  onUnanswered?(question: PersonalSubstituteUnansweredQuestion): void;
  /** How long one delivery may take before it counts as failed. */
  deliveryTimeoutMs?: number;
  checkScopes?: typeof checkUserTokenScopes;
  resolveToken?: typeof resolveUserTokenWithScopes;
  get?: typeof getJson;
  post?: typeof postJson;
  now?: () => number;
  random?: () => number;
  sleep?(ms: number, signal: AbortSignal): Promise<boolean>;
  minIntervalMs?: number;
  maxIntervalMs?: number;
  maxErrorBackoffMs?: number;
  requestTimeoutMs?: number;
  /** Exact quote reads shared by all chats/threads in one iteration; 0 disables only fallback reads. */
  quoteDetailReadLimit?: number;
  reconcileIntervalMs?: number;
  log?: Pick<typeof logger, 'info' | 'warn' | 'error'>;
}

class NativeP2pAuthStopped extends Error {}
class NativeP2pChatFailure extends Error {}
/** The chat was read; handling one of its messages failed. */
class NativeP2pDeliveryFailure extends NativeP2pChatFailure {}
class NativeP2pChatDenied extends NativeP2pChatFailure {}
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

// A timeline quote keeps its original root/parent when it becomes a topic.
// A child position always wins over any apparent root evidence.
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

function nativeP2pQuoteReadFailure(
  error: unknown,
): error is NativeP2pAuthStopped | NativeP2pRetryable {
  return error instanceof NativeP2pAuthStopped
    || (error instanceof NativeP2pRetryable && error.kind !== 'invalid_response');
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

function ownerIsSender(owner: ActiveNativeP2pConfig['owner'], sender: ReturnType<typeof senderIdentity>): boolean {
  return !!sender && sender.senderType === 'user' && !!(
    (sender.openId && sender.openId === owner.openId)
    || (sender.userId && sender.userId === owner.userId)
    || (sender.unionId && sender.unionId === owner.unionId)
  );
}

/** Preserve the visible timeline quote separately from topic-routing IDs. Only
 * a thread child's parent=root is plumbing; a root may itself be a quote that
 * later acquired a topic before polling. */
function visibleNativeQuoteMessageId(raw: Record<string, unknown>, chatId: string): string | undefined {
  const messageId = nonEmptyString(raw.parent_id) ?? nonEmptyString(raw.root_id);
  if (!messageId || messageId === raw.message_id || !/^om_[\w-]{1,157}$/.test(messageId)) return undefined;
  if (!isThreadRoot(raw, chatId) && raw.thread_id !== undefined
      && messageId === nonEmptyString(raw.root_id)) return undefined;
  return messageId;
}

/** Cheap necessary conditions only. Rejected rows still follow the ordinary
 * delivery/admission path for policy settlement and owner-presence observation;
 * this predicate merely avoids spending authenticated quote reads on them. */
function nativeP2pQuoteCandidate(
  active: ActiveNativeP2pConfig,
  chat: NativeP2pChat,
  converted: ConvertedMessage,
  knownOwnerEcho: () => boolean,
): boolean {
  const { message } = converted;
  if (converted.ownerOutboundEcho || active.mode.personalSubstitute.enableDm === false
      || message.isExternal !== false || message.p2pPeer?.isExternal !== false
      || message.p2pPeer?.chatId !== chat.chatId || message.forwarded === true
      || message.hasAttachments || message.sender.senderType !== 'user') return false;
  return !!matchPersonalSubstitutePrefix(
    message.text,
    effectivePersonalSubstituteSceneTriggerPrefixes(active.mode.personalSubstitute, 'p2p'),
  )?.text && !knownOwnerEcho();
}

function sameChatMessagePage(items: unknown[], chatId: string): Map<string, Record<string, unknown>> {
  const page = new Map<string, Record<string, unknown>>();
  for (const value of items) {
    const raw = record(value);
    const messageId = nonEmptyString(raw?.message_id);
    if (!raw || raw.chat_id !== chatId || raw.deleted === true || !messageId) continue;
    page.set(messageId, raw);
  }
  return page;
}

/** Project only bounded human text/post content. Exact message and chat IDs are
 * mandatory; a list/detail row from any other container is never summarized. */
function quotedMessageSummary(
  chat: NativeP2pChat,
  raw: Record<string, unknown>,
): ImUserBridgeQuotedMessageContext | undefined {
  const messageId = nonEmptyString(raw.message_id);
  const body = record(raw.body);
  const content = body?.content;
  const messageType = nonEmptyString(raw.msg_type) ?? nonEmptyString(raw.message_type) ?? '';
  const sender = senderIdentity(raw);
  if (!messageId || !/^om_[\w-]{1,157}$/.test(messageId) || raw.chat_id !== chat.chatId
      || raw.deleted === true || typeof content !== 'string'
      || (messageType !== 'text' && messageType !== 'post') || sender?.senderType !== 'user') return undefined;
  const rawMentions = Array.isArray(raw.mentions) ? raw.mentions : [];
  const mentions = parseNativeInboundMentions(raw.mentions, content, messageType);
  const text = nativeRoutingText(messageType, content, {
    message_id: messageId,
    chat_id: chat.chatId,
    chat_type: 'p2p',
    message_type: messageType,
    msg_type: messageType,
    content,
    mentions: rawMentions,
  }, mentions).trim();
  if (!text) return undefined;
  return {
    messageId,
    chatId: chat.chatId,
    text: Array.from(text).slice(0, MAX_QUOTED_MESSAGE_TEXT_CODE_POINTS).join(''),
    ...(sender.openId ? { senderOpenId: sender.openId } : {}),
    ...(sender.name ? { senderName: sender.name } : {}),
  };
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
  private readonly quoteDetailReadLimit: number;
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
  /** Root context is reusable only within one readable configuration generation.
   * A policy/lane change creates another active object; a restart is conservative too. */
  private readonly rootContextAdmissions = new WeakMap<ActiveNativeP2pConfig, Map<string, string>>();
  private readonly lookback = new NativeGroupThreadLookback();
  private readonly credential = new CredentialBackoff();
  private reportedScopeProblem?: string;
  private readonly failingDeliveries: FailingDeliveries;
  /** Whether this round could read messages; unset while it has not tried. */
  private roundVerdict?: 'ok' | 'credential' | 'provider';
  private previousActiveRanks = new Map<string, number>();
  private deferredChatIds = new Set<string>();
  private stableCursorChatId?: string;
  private activeReadOwed = false;
  private supplementalFailureLogged = false;
  private unverifiedThreadLogged = false;
  private roundBackoff?: AbortController;
  private roundFailures = 0;
  private retryOwnerKey?: string;
  private readonly chatRetries = new Map<string, { count: number; retryAt: number }>();

  constructor(private readonly options: PersonalSubstituteNativeP2pPollerOptions) {
    this.store = options.store ?? new PersonalSubstituteNativeP2pStore(config.session.dataDir);
    this.log = options.log ?? logger;
    this.failingDeliveries = new FailingDeliveries(CHAT_DELIVERY_GIVE_UP_MS, question => {
      this.log.warn(`[personal-substitute-native-p2p:${options.larkAppId}] skipped message=${question.messageId} after repeated delivery failures error=${question.reason}`);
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
    this.quoteDetailReadLimit = boundedInteger(
      options.quoteDetailReadLimit, DEFAULT_QUOTE_DETAIL_READ_LIMIT, 0, MESSAGE_PAGE_SIZE,
    );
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
    this.lookback.reset();
    this.supplementalFailureLogged = false;
    this.unverifiedThreadLogged = false;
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
    if (checked.state !== 'ready') {
      this.options.onIntakeState?.({ state: 'stalled', problem: 'authorization' });
      if (this.reportedScopeProblem !== key) {
        this.log.warn(`[personal-substitute-native-p2p:${this.options.larkAppId}] authorization required state=${checked.state} missing=${checked.missingScopes.join(',')}`);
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
      throw new NativeP2pRetryable('network');
    }
    if (signal.aborted) return undefined;
    const granted = snapshot?.scopes ?? [];
    if (!snapshot?.accessToken || !requiredScopes.every(scope =>
      granted.some(candidate => larkScopeSatisfies(scope, candidate)))) {
      // A renewal that failed on the network also ends up here, so try again.
      this.credential.refuse(key, this.now());
      this.options.onIntakeState?.({ state: 'stalled', problem: 'credential' });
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
    batch?: { chat_ids: string[] },
    maxAttempts = REQUEST_MAX_ATTEMPTS,
  ): Promise<Record<string, unknown>> {
    const bot = this.bot();
    const origin = larkHosts(normalizeBrand(bot.brand), bot.openApiBaseUrl).openApi;
    const detail = path.startsWith('/open-apis/im/v1/messages/');
    const isolated = detail || path.endsWith('/messages') || !!batch;
    const attempts = detail ? 1 : maxAttempts;
    let response: PostJsonResult | undefined;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        const url = `${origin}${path}${params.size ? '?' + params : ''}`;
        const options = {
          headers: { authorization: `Bearer ${auth.token}` },
          timeoutMs: this.requestTimeoutMs,
          // Reuse the normal pool first. Only a failed transport attempt needs a
          // fresh connection; forcing Connection: close on every GET amplifies
          // cold-connect resets without making the request more correct.
          freshConnection: attempt > 0,
          maxResponseBytes: RESPONSE_MAX_BYTES,
          signal,
        };
        response = batch ? await (this.options.post ?? postJson)(url, batch, options)
          : await (this.options.get ?? getJson)(url, options);
        break;
      } catch (error) {
        if (signal.aborted) throw error;
        if (!transientNetworkError(error) || attempt === attempts - 1) {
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
    // Explicit credential failures outrank every resource-local classification,
    // including when Feishu wraps them in an HTTP 200/403/5xx response. Being
    // denied one chat, topic or message says nothing about the others.
    const denied = response.status === 403 || DENIED_ERROR_CODES.has(providerCode);
    if (response.status === 401 || AUTH_ERROR_CODES.has(providerCode) || (denied && !isolated)) {
      this.credential.refuse(auth.credentialKey, this.now());
      throw new NativeP2pAuthStopped();
    }
    if (response.status === 429 || RATE_LIMIT_ERROR_CODES.has(providerCode)) {
      throw new NativeP2pRetryable('rate_limited');
    }
    // An unresolved topic root is given up on a chat failure. Being denied may
    // be temporary, so keep it for another try.
    if (detail && DENIED_ERROR_CODES.has(providerCode)) throw new NativeP2pRetryable('provider');
    if (denied) throw new NativeP2pChatDenied();
    if (detail && response.status >= 500) throw new NativeP2pRetryable('provider');
    if (response.status >= 500) {
      if (path.endsWith('/messages')) throw new NativeP2pChatFailure();
      throw new NativeP2pRetryable('provider');
    }
    const success = detail ? response.status === 200 : response.status >= 200 && response.status < 300;
    if (!success || body?.code !== 0 || !record(body.data)) {
      const pageToken = params.get('page_token');
      if (pageToken) throw new NativeP2pInvalidContinuation(pageToken);
      if ((path.endsWith('/messages') && response.status >= 400 && response.status < 500)
          || (detail && [400, 404, 410, 422].includes(response.status))) {
        throw new NativeP2pChatFailure();
      }
      throw new NativeP2pRetryable('invalid_response');
    }
    if (path.endsWith('/messages')) this.credential.accept();
    return record(body.data)!;
  }

  /** Read only the active-first window. Page two is an optional supplement when
   * bots crowd humans out of page one; no discovery token survives the round. */
  private async discoverChats(
    active: ActiveNativeP2pConfig,
    auth: { token: string; credentialKey: string },
    roundStartedAtMs: number,
    signal: AbortSignal,
  ): Promise<{ firstPage: NativeP2pChat[]; supplemental: NativeP2pChat[]; blocked: Set<string> }> {
    const blocked = new Set<string>();
    const firstPage: NativeP2pChat[] = [];
    const supplemental: NativeP2pChat[] = [];
    const seen = new Map<string, NativeP2pChat>();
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
        chats = readChatMetadata(data.items, seen, blocked);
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
        revokedPeers: blocked,
      });
      if (page === 0) firstPage.push(...chats);
      else supplemental.push(...chats);
      if (!next || page > 0 || firstPage.length >= MAX_CHATS_PER_ITERATION) break;
      // Page two is never a continuation for the next round.
      visitedPageTokens.add(next);
      pageToken = next;
    }
    return { firstPage, supplemental, blocked };
  }

  private async quotedMessageContext(
    active: ActiveNativeP2pConfig,
    auth: { token: string; credentialKey: string },
    chat: NativeP2pChat,
    converted: ConvertedMessage,
    currentPage: ReadonlyMap<string, Record<string, unknown>>,
    budget: { remaining: number },
    signal: AbortSignal,
    thread?: NativeP2pThread,
  ): Promise<ImUserBridgeQuotedMessageContext | undefined> {
    if (!nativeP2pQuoteCandidate(active, chat, converted, () =>
      isPersonalSubstituteOwnerMessage(this.options.larkAppId, chat.chatId, converted.messageId))) return undefined;
    // Root admission in another config generation may belong to another DM scope
    // or privilege-lane Session. Reuse context only from an admitted reply that
    // carried it for this exact active generation; restart remains conservative.
    const contextAdmission = thread
      ? this.rootContextAdmissions.get(active)?.get(thread.rootMessageId) : undefined;
    if (thread && (!contextAdmission || !this.persistedAdmission(chat.chatId, contextAdmission))) {
      converted.message.nativeQuotedMessageId ??= thread.rootMessageId;
    }
    const parentMessageId = converted.message.nativeQuotedMessageId;
    if (!parentMessageId) return undefined;
    const fromPage = currentPage.get(parentMessageId);
    const pageSummary = fromPage && quotedMessageSummary(chat, fromPage);
    if (pageSummary?.messageId === parentMessageId) return pageSummary;
    if (budget.remaining <= 0) return undefined;
    budget.remaining -= 1;
    try {
      // One best-effort exact read. `request` uses the already authorized owner
      // user token; no Bot token or cross-chat history fallback exists here.
      const data = await this.request(
        auth,
        `/open-apis/im/v1/messages/${encodeURIComponent(parentMessageId)}`,
        new URLSearchParams({ with_sender_name: 'true' }),
        signal,
      );
      if (!Array.isArray(data.items) || data.items.length !== 1) return undefined;
      const quoted = record(data.items[0]);
      const summary = quoted && quotedMessageSummary(chat, quoted);
      return summary?.messageId === parentMessageId ? summary : undefined;
    } catch (error) {
      if (signal.aborted || nativeP2pQuoteReadFailure(error)) throw error;
      // Resource-local quote failures are an enhancement miss, never a reason
      // to retry or lose the authored request. Auth, throttling and transport/
      // provider failures settle this message, then enter the existing retry path.
      return undefined;
    }
  }

  private inboundMessage(
    active: ActiveNativeP2pConfig,
    chat: NativeP2pChat,
    raw: Record<string, unknown>,
  ): ConvertedMessage | undefined {
    const messageId = nonEmptyString(raw.message_id);
    const createdAtMs = Number(raw.create_time);
    const body = record(raw.body);
    const content = body?.content;
    if (!messageId || messageId !== raw.message_id || !/^om_[\w-]{1,157}$/.test(messageId) || !Number.isSafeInteger(createdAtMs) || createdAtMs < 0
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
    const senderOpenId = resolveNativePersonalSubstituteSenderOpenId(active.mode.targets, sender, peerOpenId);
    const isOwnerSelfChat = !chat.isExternal && peerOpenId === active.owner.openId
      && senderOpenId === active.owner.openId && self;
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
    // A provider-verified topic root is anchored to itself even when its old
    // timeline quote fields point elsewhere. Children keep their exact evidence.
    const topicRoot = isThreadRoot(raw, chat.chatId);
    const rootMessageId = topicRoot ? messageId : nonEmptyString(raw.root_id);
    const parentMessageId = topicRoot ? undefined : nonEmptyString(raw.parent_id);
    const quotedMessageId = visibleNativeQuoteMessageId(raw, chat.chatId);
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
        ...(rootMessageId ? { rootMessageId } : {}),
        ...(parentMessageId ? { parentMessageId } : {}),
        ...(quotedMessageId ? { nativeQuotedMessageId: quotedMessageId } : {}),
        ...(topicRoot ? { nativeTopicRoot: true as const } : {}),
        ...(nonEmptyString(raw.thread_id) ? { threadId: nonEmptyString(raw.thread_id) } : {}),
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

  private persistedAdmission(chatId: string, messageId: string): boolean {
    return (this.options.hasPersistedAdmission ?? ((chat, message) =>
      hasNativeP2pAdmission(this.options.larkAppId, chat, message, dirname(this.store.filename))))(chatId, messageId);
  }

  private persistedOutcome(chatId: string, messageId: string): boolean {
    return this.persistedAdmission(chatId, messageId) || (this.options.hasPersistedSettlement ?? ((chat, message) =>
      hasNativeP2pSettlement(this.options.larkAppId, chat, message, dirname(this.store.filename))))(chatId, messageId);
  }

  private recordSettlement(chatId: string, messageId: string): void {
    (this.options.recordPersistedSettlement ?? ((chat, message) =>
      recordNativeP2pSettlement(this.options.larkAppId, chat, message, dirname(this.store.filename))))(chatId, messageId);
  }

  private async deliverCandidate(
    active: ActiveNativeP2pConfig, chatId: string, converted: ConvertedMessage, signal: AbortSignal,
    thread?: NativeP2pThread,
  ): Promise<void> {
    const appId = this.options.larkAppId;
    const owner = active.owner;
    const { messageId, createdAtMs } = converted;
    let rootContextDelivered = false;
    if (!this.persistedOutcome(chatId, messageId)) {
      if (thread) {
        thread.pending = messageId;
        if (!this.store.updateThread(appId, owner.openId, active.epoch, thread, 'claim')) throw new NativeP2pChatFailure();
      } else this.store.claimMessage(appId, owner.openId, chatId, messageId);
      try {
        // readChat has already rejected every non-root with a thread id. A
        // first-seen root without a durable outcome still needs its opening
        // admission; discovery-only settlement is reserved for known outcomes.
        // Thread echoes and known owner receipts remain observation-only.
        const route = !thread
          || (!converted.ownerOutboundEcho && !isPersonalSubstituteOwnerMessage(appId, chatId, messageId));
        if (route) {
          // Stopping waits for this, so that a late success is still recorded.
          await boundedDelivery(() => this.options.deliver(converted.message, {
            nativeP2p: true,
            self: {
              openId: owner.openId,
              ...(owner.userId ? { userId: owner.userId } : {}),
              ...(owner.unionId ? { unionId: owner.unionId } : {}),
              ...(owner.name ? { name: owner.name } : {}),
            },
            ownerOutboundEcho: converted.ownerOutboundEcho,
            ...(converted.message.hasAttachments ? { unsupported: true as const } : {}),
          }), undefined, this.options.deliveryTimeoutMs);
          rootContextDelivered = !!thread
            && converted.message.quotedMessage?.messageId === thread.rootMessageId;
          this.options.onIntakeState?.({ state: 'working' });
        }
      } catch (error) {
        // A durable FIFO/opening write owns even a turn whose cleanup failed.
        if (!this.persistedOutcome(chatId, messageId)) {
          if (signal.aborted || !this.failingDeliveries.giveUp({
            messageId, eventId: converted.message.eventId,
            ...(converted.message.chatName ? { chatName: converted.message.chatName } : {}),
            reason: error instanceof Error ? error.message : String(error),
          }, this.now())) throw new NativeP2pDeliveryFailure();
        }
      }
      // Always commit the exact durable outcome before advancing a JSON cursor.
      this.recordSettlement(chatId, messageId);
      if (signal.aborted) return;
    }
    // Fetching a summary during rediscovery, or admitting only its bare ID after
    // a detail failure, does not prove this Session received the root body.
    if (thread && rootContextDelivered && this.persistedAdmission(chatId, messageId)) {
      const admitted = this.rootContextAdmissions.get(active) ?? new Map<string, string>();
      admitted.set(thread.rootMessageId, messageId);
      this.rootContextAdmissions.set(active, admitted);
    }
    if (thread) {
      delete thread.pending;
      thread.settled.push(messageId);
      thread.lastActivityMs = Math.max(thread.lastActivityMs, createdAtMs);
      this.store.updateThread(appId, owner.openId, active.epoch, thread, 'settle');
    } else this.store.settleMessage(appId, owner.openId, chatId, messageId, createdAtMs);
  }

  private noteUnverifiedThread(): void {
    if (this.unverifiedThreadLogged) return;
    this.unverifiedThreadLogged = true;
    this.log.warn('[personal-substitute-native-p2p] unverified_thread: inconsistent topic evidence, delivery suppressed');
  }

  private async readChat(
    active: ActiveNativeP2pConfig,
    auth: { token: string; credentialKey: string },
    chat: NativeP2pChat,
    signal: AbortSignal,
    quoteDetailBudget: { remaining: number },
  ): Promise<number> {
    let cursor = this.store.cursor(this.options.larkAppId, active.owner.openId, chat.chatId);
    if (!cursor) throw new Error('native_p2p_chat_not_initialized');
    let activity = 0;
    let knownTopics: Map<string, string | undefined> | undefined;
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
      const currentPage = sameChatMessagePage(data.items, chat.chatId);
      for (const value of data.items) {
        if (signal.aborted) throw new Error('native_p2p_iteration_aborted');
        const raw = record(value);
        if (!raw || (nonEmptyString(raw.chat_id) && raw.chat_id !== chat.chatId)) continue;
        if (raw.deleted === true) {
          const messageId = nonEmptyString(raw.message_id);
          if (!messageId || !cursor!.pendingMessageIds.has(messageId)) continue;
          // Recalled while its delivery was interrupted: there is nothing left to
          // finish, and waiting for it would keep the chat at this position.
          const recalledAtMs = Number(raw.create_time);
          this.recordSettlement(chat.chatId, messageId);
          this.store.settleMessage(this.options.larkAppId, active.owner.openId, chat.chatId, messageId,
            Number.isSafeInteger(recalledAtMs) && recalledAtMs >= 0 ? recalledAtMs : cursor!.watermarkMs);
          cursor = this.store.cursor(this.options.larkAppId, active.owner.openId, chat.chatId)!;
          continue;
        }
        if (raw.thread_id !== undefined) {
          // The chat page only exposes roots. A root can acquire a topic
          // after settlement. Never route a child using this container.
          if (!chat.peerOpenId || chat.isExternal) continue;
          if (!isThreadRoot(raw, chat.chatId)) {
            this.noteUnverifiedThread();
            continue;
          }
          knownTopics ??= new Map(this.store.trackedThreads(this.options.larkAppId, active.owner.openId)
            .filter(({ thread }) => thread.chatId === chat.chatId)
            .map(({ thread }) => [thread.rootMessageId, thread.threadId]));
          if (knownTopics.get(raw.message_id) !== raw.thread_id) {
            const created = Number(raw.create_time);
            if (!this.store.trackThread(this.options.larkAppId, active.owner.openId, active.epoch, {
              chatId: chat.chatId, rootMessageId: raw.message_id, threadId: raw.thread_id,
              lastActivityMs: Number.isSafeInteger(created) && created >= 0 ? created : 0,
            }, this.now())) continue;
            knownTopics.set(raw.message_id, raw.thread_id);
          }
        }
        const converted = this.inboundMessage(active, chat, raw);
        if (!converted) continue;
        if (cursor!.settledMessageIds.has(converted.messageId)) continue;
        const alreadyPending = cursor!.pendingMessageIds.has(converted.messageId);
        // A pending message may be older than a later watermark in the same
        // interrupted page. Only that durable pending marker bypasses this filter.
        if (converted.createdAtMs < Math.max(cursor!.watermarkMs, readFromMs) && !alreadyPending) continue;
        let quotedMessage: ImUserBridgeQuotedMessageContext | undefined;
        let quoteReadFailure: NativeP2pAuthStopped | NativeP2pRetryable | undefined;
        try {
          quotedMessage = await this.quotedMessageContext(
            active, auth, chat, converted, currentPage, quoteDetailBudget, signal,
          );
        } catch (error) {
          if (!nativeP2pQuoteReadFailure(error)) throw error;
          quoteReadFailure = error;
        }
        if (quotedMessage) converted.message.quotedMessage = quotedMessage;
        await this.deliverCandidate(active, chat.chatId, converted, signal);
        // Preserve retry/backoff without losing the request whose optional
        // quote read failed. Later rows were never claimed and replay.
        if (quoteReadFailure) {
          // Only the optional detail read is chat-local here. Message-page
          // transport/provider failures keep the existing global round policy.
          if (quoteReadFailure instanceof NativeP2pRetryable
              && (quoteReadFailure.kind === 'network' || quoteReadFailure.kind === 'provider')) {
            throw new NativeP2pChatFailure();
          }
          throw quoteReadFailure;
        }
        if (signal.aborted) return activity;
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
      if (!cursor) throw new Error('native_p2p_chat_not_initialized');
      if (!next) break;
      visited.add(next);
      pageToken = next;
    }
    return activity;
  }

  /** Old interrupted cursors can lack peer evidence and fall outside discovery.
   * One read-only batch is shared across all such cursors in this round. */
  private async recoverPeers(
    active: ActiveNativeP2pConfig, auth: { token: string; credentialKey: string },
    chats: NativeP2pChat[], signal: AbortSignal,
  ): Promise<void> {
    if (!chats.length) return;
    const requested = new Map(chats.map(chat => [chat.chatId, chat]));
    let data;
    try {
      data = await this.request(auth, '/open-apis/im/v1/chats/batch_query',
        new URLSearchParams({ user_id_type: 'open_id' }), signal, { chat_ids: [...requested.keys()] });
    } catch (error) {
      if (signal.aborted || error instanceof NativeP2pAuthStopped
          || (error instanceof NativeP2pRetryable && error.kind === 'rate_limited')) throw error;
      return;
    }
    const items = data.items ?? data.chats;
    if (!Array.isArray(items)) return;
    const recovered: NativeP2pChat[] = [];
    for (const chat of readChatMetadata(items)) {
      if (!chat.peerOpenId) continue;
      const cached = requested.get(chat.chatId);
      if (!cached || cached.isExternal !== chat.isExternal) continue;
      recovered.push(Object.assign(cached, chat));
    }
    if (recovered.length) this.store.registerDiscoveredChats({
      larkAppId: this.options.larkAppId, ownerOpenId: active.owner.openId, chats: recovered, discoveredAtMs: this.now(),
    });
  }

  /** The newest page of a chat or topic. Lark hides topic replies in chat
   * listings and ignores thread time ranges. */
  private async newestMessages(
    auth: { token: string; credentialKey: string }, type: 'chat' | 'thread', id: string, signal: AbortSignal,
    maxAttempts?: number,
  ): Promise<unknown[]> {
    const data = await this.request(auth, '/open-apis/im/v1/messages', new URLSearchParams({
      container_id_type: type, container_id: id, sort_type: 'ByCreateTimeDesc',
      page_size: String(MESSAGE_PAGE_SIZE), with_sender_name: 'true',
    }), signal, undefined, maxAttempts);
    if (!Array.isArray(data.items)) throw new NativeP2pChatFailure();
    return data.items.slice(0, MESSAGE_PAGE_SIZE);
  }

  /** The replies of a topic that are recent enough to answer, oldest first. They
   * are told apart by exact ids rather than the chat watermark, because
   * timestamps within a topic can arrive out of order. */
  private threadReplies(
    active: ActiveNativeP2pConfig, chat: NativeP2pChat,
    thread: Pick<NativeP2pThread, 'rootMessageId' | 'threadId' | 'pending'>,
    baselineAtMs: number, items: readonly unknown[],
  ): Array<{ converted: ConvertedMessage }> {
    const rows = items.flatMap(value => {
      const raw = record(value);
      if (!raw || raw.deleted === true) return [];
      if (raw.chat_id !== chat.chatId || raw.thread_id !== thread.threadId
          || raw.root_id !== thread.rootMessageId || raw.message_id === thread.rootMessageId) {
        this.noteUnverifiedThread();
        return [];
      }
      const converted = this.inboundMessage(active, chat, raw);
      if (!converted || (thread.pending !== converted.messageId
          && converted.createdAtMs < nativeReadPositionMs(baselineAtMs, this.now()))) return [];
      const position = Number(raw.thread_message_position ?? NaN);
      return [{ converted, position: Number.isSafeInteger(position) && position >= 0 ? position : Number.MAX_SAFE_INTEGER }];
    });
    rows.sort((a, b) => a.position - b.position || a.converted.createdAtMs - b.converted.createdAtMs);
    return rows;
  }

  private async readThread(
    active: ActiveNativeP2pConfig, auth: { token: string; credentialKey: string },
    chat: NativeP2pChat, thread: NativeP2pThread, baselineAtMs: number, signal: AbortSignal,
    quoteDetailBudget: { remaining: number },
  ): Promise<number> {
    const appId = this.options.larkAppId;
    const ownerId = active.owner.openId;
    if (!thread.threadId) {
      // A successful POST is never repeated to obtain a missing topic id.
      const data = await this.request(auth, '/open-apis/im/v1/messages/' + thread.rootMessageId,
        new URLSearchParams(), signal);
      if (signal.aborted) return 0;
      const root = Array.isArray(data.items) && record(data.items[0]);
      if (!root || root.message_id !== thread.rootMessageId || !isThreadRoot(root, chat.chatId)
          || !this.store.trackThread(appId, ownerId, active.epoch, { ...thread, threadId: root.thread_id }, this.now())) {
        throw new NativeP2pChatFailure();
      }
      thread.threadId = root.thread_id;
    }
    const items = await this.newestMessages(auth, 'thread', thread.threadId, signal);
    const currentPage = sameChatMessagePage(items, chat.chatId);
    const rows = this.threadReplies(active, chat, thread, baselineAtMs, items);
    let activity = 0;
    for (const { converted } of rows) {
      if (signal.aborted) break;
      if (thread.settled.includes(converted.messageId)) continue;
      let quotedMessage: ImUserBridgeQuotedMessageContext | undefined;
      let quoteReadFailure: NativeP2pAuthStopped | NativeP2pRetryable | undefined;
      try {
        quotedMessage = await this.quotedMessageContext(
          active, auth, chat, converted, currentPage, quoteDetailBudget, signal, thread,
        );
      } catch (error) {
        if (!nativeP2pQuoteReadFailure(error)) throw error;
        quoteReadFailure = error;
      }
      if (quotedMessage) converted.message.quotedMessage = quotedMessage;
      await this.deliverCandidate(active, chat.chatId, converted, signal, thread);
      if (quoteReadFailure) throw quoteReadFailure;
      activity += 1;
    }
    return activity;
  }

  private async readThreads(
    active: ActiveNativeP2pConfig, auth: { token: string; credentialKey: string },
    signal: AbortSignal, blocked: Set<string>, quoteDetailBudget: { remaining: number },
  ): Promise<number> {
    const threads = this.store.trackedThreads(this.options.larkAppId, active.owner.openId);
    const roots = new Set(threads.map(({ thread }) => thread.rootMessageId));
    for (const id of this.chatRetries.keys()) {
      if (id.startsWith('om_') && !roots.has(id)) this.chatRetries.delete(id);
    }
    let activity = 0;
    let remaining = MAX_THREADS_PER_ITERATION;
    for (const { thread, chat, baselineAtMs } of threads) {
      if (signal.aborted || !remaining) break;
      const key = thread.rootMessageId;
      if (!chat?.peerOpenId || chat.isExternal || blocked.has(thread.chatId)
          || (this.chatRetries.get(key)?.retryAt ?? 0) > this.now()) continue;
      remaining--;
      let complete = false;
      try {
        const read = await this.readThread(active, auth, chat, thread, baselineAtMs, signal, quoteDetailBudget);
        if (read > 0) this.lookback.noteRead(thread.chatId);
        activity += read;
        complete = true;
        if (!signal.aborted) this.chatRetries.delete(key);
      } catch (error) {
        if (signal.aborted) throw error;
        if (!thread.threadId && error instanceof NativeP2pChatFailure) {
          this.store.updateThread(this.options.larkAppId, active.owner.openId, active.epoch, thread, 'discard');
          this.chatRetries.delete(key);
          continue;
        }
        if (!(error instanceof NativeP2pChatFailure || nativeP2pChatConflict(error)
            || (error instanceof NativeP2pRetryable && error.kind !== 'rate_limited'))) throw error;
        this.noteChatFailure(key);
      }
      // A global stop or throttle must leave this turn at the front on restart.
      if (!signal.aborted) this.store.updateThread(this.options.larkAppId, active.owner.openId, active.epoch, thread, complete ? 'read' : 'rotate');
    }
    return activity;
  }

  /** Find topics opened or continued on messages that the chat read has already
   * passed. This only starts tracking them; the topic read of the next round
   * delivers their replies, with its own claims and settlements. */
  private async lookBackForThreads(
    active: ActiveNativeP2pConfig, auth: { token: string; credentialKey: string },
    signal: AbortSignal, blocked: ReadonlySet<string>,
  ): Promise<number> {
    const appId = this.options.larkAppId;
    const ownerId = active.owner.openId;
    const startedAtMs = this.now();
    const outOfTime = () => signal.aborted || this.now() - startedAtMs >= LOOKBACK_TIME_LIMIT_MS;
    const { baselineAtMs, chats, trackedThreadIds, threadRoom } = this.store.snapshot(appId, ownerId, startedAtMs);
    // Topics that do not fit yet stay queued here instead of pushing out others
    // whose replies nobody has read.
    let room = threadRoom;
    const hasRoom = () => room > 0;
    const readable = (chatId: string): { chat: NativeP2pChat; watermarkMs: number } | undefined => {
      const known = blocked.has(chatId) ? undefined : chats.get(chatId);
      if (!known?.chat.peerOpenId || known.chat.isExternal) return undefined;
      // The chat read starts here too, so it never reports an older root that
      // arrived while nothing was being read. Finding its topic is up to us.
      return { chat: known.chat, watermarkMs: nativeReadPositionMs(known.watermarkMs, startedAtMs) };
    };
    /** A single chat or topic that cannot be read must not end the round. */
    const local = (error: unknown): boolean => !signal.aborted && (error instanceof NativeP2pChatFailure
      || nativeP2pChatConflict(error) || (error instanceof NativeP2pRetryable && error.kind !== 'rate_limited'));
    this.lookback.retain(chatId => !!readable(chatId));
    const due = this.lookback.takeDueChats(startedAtMs, MAX_LOOKBACKS_PER_ITERATION,
      chatId => (this.chatRetries.get(chatId)?.retryAt ?? 0) <= startedAtMs, hasRoom);
    for (const chatId of due) {
      if (outOfTime()) break;
      const known = readable(chatId);
      if (!known) { this.lookback.forget(chatId); continue; }
      try {
        const items = await this.newestMessages(auth, 'chat', chatId, signal, 1);
        this.lookback.noteListed(chatId, {
          now: startedAtMs,
          watermarkMs: known.watermarkMs,
          roots: items.flatMap(value => {
            const raw = record(value);
            const createdAtMs = Number(raw?.create_time);
            return raw && isThreadRoot(raw, chatId) && Number.isSafeInteger(createdAtMs)
              ? [{ threadId: raw.thread_id, rootMessageId: raw.message_id, createdAtMs }] : [];
          }),
          polled: trackedThreadIds,
          // A failed topic already waits for the next listing of its chat.
          backingOff: () => false,
        });
      } catch (error) {
        if (!local(error)) throw error;
        this.lookback.noteListFailed(chatId, count => this.failureRetryAt(count));
      }
    }
    let found = 0;
    let probes = 0;
    for (; probes < MAX_LOOKBACK_PROBES_PER_ITERATION && !outOfTime(); probes += 1) {
      const probe = this.lookback.takeProbe(startedAtMs, hasRoom);
      if (!probe) break;
      const { chatId, threadId, rootMessageId } = probe;
      const known = readable(chatId);
      if (!known || !rootMessageId) { this.lookback.forget(chatId); continue; }
      try {
        const items = await this.newestMessages(auth, 'thread', threadId, signal, 1);
        // Judge a reply exactly as the topic read will. Counting one it skips
        // would start tracking the topic again and again for nothing.
        const replies = this.threadReplies(active, known.chat, { rootMessageId, threadId },
          baselineAtMs, items).map(({ converted }) => converted);
        const lastActivityMs = Math.max(0, ...replies.map(reply => reply.createdAtMs));
        const unseen = replies.some(reply => !this.persistedOutcome(chatId, reply.messageId))
          && this.store.trackThread(appId, ownerId, active.epoch, {
            chatId, rootMessageId, threadId, lastActivityMs,
          }, startedAtMs);
        if (unseen) { found += 1; room -= 1; }
        this.lookback.noteProbed(probe, {
          now: startedAtMs, watermarkMs: known.watermarkMs, newestAtMs: lastActivityMs, found: unseen,
          // The topic read does not go beyond the newest page either.
          coveredBaseline: true,
        });
      } catch (error) {
        if (!local(error)) throw error;
        this.lookback.noteProbeFailed(probe);
      }
    }
    // Stay at the fast cadence while a chat's activity is unexplained.
    return found || (probes > 0 && this.lookback.hasUrgentBacklog() ? 1 : 0);
  }

  private failureRetryAt(count: number): number {
    const exponential = Math.min(this.maxErrorBackoffMs,
      this.minIntervalMs * 2 ** Math.min(count - 1, 10));
    const jitter = 0.5 + Math.min(1, Math.max(0, this.random())) * 0.5;
    return this.now() + Math.max(1, Math.floor(exponential * jitter));
  }

  private noteChatFailure(chatId: string): void {
    const count = (this.chatRetries.get(chatId)?.count ?? 0) + 1;
    this.chatRetries.set(chatId, { count, retryAt: this.failureRetryAt(count) });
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
    const { firstPage, supplemental, blocked } = await this.discoverChats(active, auth, roundStartedAtMs, signal);
    if (signal.aborted) return 0;
    const activeWindow = [...firstPage, ...supplemental].filter(chat => !blocked.has(chat.chatId));
    const currentRanks = new Map(activeWindow.map((chat, rank) => [chat.chatId, rank]));
    const interrupted = this.store.listInterruptedChats(this.options.larkAppId, active.owner.openId)
      .filter(chat => !blocked.has(chat.chatId));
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
    const legacy = selected.filter(chat => !chat.peerOpenId && !currentRanks.has(chat.chatId));
    let queriedPeers = false;
    let activity = 0;
    const quoteDetailBudget = { remaining: this.quoteDetailReadLimit };
    if (activeWindow.length === 0) {
      this.credential.accept();
      this.roundVerdict = 'ok';
    }
    // One chat that refuses is its own problem; all of them mean nobody is heard.
    // With every chat backing off a round says nothing either way.
    const unreadable = (problem: 'credential' | 'provider') => {
      if (this.roundVerdict !== 'ok') this.roundVerdict = (this.roundVerdict ?? problem) === problem ? problem : 'provider';
    };
    let transportFailed = false;
    // Before any read of this round moves a chat's position.
    const positions = this.store.snapshot(this.options.larkAppId, active.owner.openId, this.now()).chats;
    this.lookback.observe(activeWindow.map(chat => chat.chatId), chatId => positions.get(chatId)?.watermarkMs);
    for (const chat of selected) {
      if (signal.aborted) break;
      nextDeferred.delete(chat.chatId);
      if (!interruptedIds.has(chat.chatId)) this.activeReadOwed = false;
      if (stableIds.has(chat.chatId)) this.stableCursorChatId = chat.chatId;
      try {
        // Backfill only interrupted legacy rows outside the discovery window.
        // Keep a reserved active slot ahead of this request after throttling.
        if (!chat.peerOpenId && !currentRanks.has(chat.chatId)) {
          if (!queriedPeers) {
            queriedPeers = true;
            await this.recoverPeers(active, auth, legacy, signal);
          }
          if (!chat.peerOpenId) throw new NativeP2pChatFailure();
        }
        const read = await this.readChat(active, auth, chat, signal, quoteDetailBudget);
        this.roundVerdict = 'ok';
        if (read > 0) this.lookback.noteRead(chat.chatId);
        activity += read;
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
          if (error instanceof NativeP2pDeliveryFailure) this.roundVerdict = 'ok';
          else unreadable(error instanceof NativeP2pChatDenied ? 'credential' : 'provider');
          continue;
        }
        if (error instanceof NativeP2pRetryable && error.kind !== 'rate_limited') {
          // The chats were listed a moment ago, so one failing request is this
          // chat's own trouble. A second one ends the round: the connection may
          // be down, and every further chat would have to time out as well.
          this.noteChatFailure(chat.chatId);
          unreadable('provider');
          if (!transportFailed) { transportFailed = true; continue; }
        }
        throw error;
      }
    }
    // A separate budget follows the whole chat lane, even if discovery was
    // empty. Thread retries can never consume a reserved active-chat slot.
    if (!signal.aborted) activity += await this.readThreads(active, auth, signal, blocked, quoteDetailBudget);
    if (!signal.aborted) activity += await this.lookBackForThreads(active, auth, signal, blocked);
    return activity;
  }

  private async run(stopSignal: AbortSignal): Promise<void> {
    this.roundFailures = 0;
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
        this.roundFailures = 0;
        idleIntervalMs = activity > 0
          ? this.minIntervalMs
          : Math.min(this.maxIntervalMs, idleIntervalMs * 2);
        await this.delay(idleIntervalMs, iteration.signal);
      } catch (error) {
        if (iteration.signal.aborted || stopSignal.aborted || generation !== this.generation) continue;
        if (error instanceof NativeP2pAuthStopped) {
          this.options.onIntakeState?.({ state: 'stalled', problem: 'credential' });
          this.log.warn(`[personal-substitute-native-p2p:${this.options.larkAppId}] provider revoked or rejected authorization; polling pauses before it tries again`);
          continue;
        }
        // Some chats may have been read before the round broke off. A rate limit
        // is different: it cuts every round short, and always at the far end.
        const readable = error instanceof NativeP2pRetryable && error.kind !== 'rate_limited' && this.roundVerdict === 'ok';
        this.options.onIntakeState?.(readable ? { state: 'ok' } : { state: 'stalled', problem: 'provider' });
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
