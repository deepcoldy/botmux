import { isNativeTopicId } from '../../core/native-topic-id.js';
import { assertMessageTopicAvailable, createTopicMessageLookupCache, TopicSendError, type TopicMessageLookup } from '../../cli/topic-send-guard.js';
import { guardReplyFooterSessionName, noteReplyFooterHomeMessage, noteReplyFooterHomeReply } from './reply-footer-home.js';
import { noteLarkDeliveryTarget } from './delivery-target.js';
import { readFileSync, writeFileSync, createWriteStream, createReadStream, mkdirSync, mkdtempSync, rmSync, statSync, existsSync, lstatSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, basename, join } from 'node:path';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import type { Client } from '@larksuiteoapi/node-sdk';
import { createDetachedLarkClient, getBotClient, getBotUploadClient, getAllBots, getBot, formatLarkError, LarkTransportDisabledError, type BotConfig } from '../../bot-registry.js';
import { loadBotConfigs, LARK_REQUEST_TIMEOUT_MS } from '../../bot-registry.js';
import { isBotEntryDisabled } from '../../core/bot-entry-disabled.js';
import { config } from '../../config.js';
import { emitHookEvent, type ManagedHookOrigin } from '../../services/hook-runner.js';
import { logger } from '../../utils/logger.js';
import { BoundedMap } from '../../utils/bounded-map.js';
import { resolveUserTokenWithScopes } from '../../utils/user-token.js';
import { RESOURCE_DOWNLOAD_OAUTH_SCOPES } from '../../utils/lark-scope-catalog.js';
import { listObservedBots } from '../../services/observed-bots-store.js';
import { getBotCapability } from '../../services/bot-profile-store.js';
import { getGroupContextSettings } from '../../services/group-context-settings-store.js';
import { botsInfoObjectEntries, isBotsInfoRouteEntry } from '../../services/bots-info-shape.js';
import type { GroupContextDeliveryBinding } from '../../services/group-context-delivery-store.js';
import { resolveTeamRoleFile } from '../../core/role-resolver.js';
import { type Brand, larkHosts, normalizeBrand, sdkDomain } from './lark-runtime-hosts.js';
import { canonicalMobileKey, isMobileEntry, normalizeMobileEntry } from '../../setup/bot-config-editor.js';
import { stampBotmuxCallbackMarkers } from './callback-button-marker.js';
import { prepareLocalAddressContent, sanitizeLocalAddressNode } from './local-address-policy.js';
import { prepareLarkMentionContent, prepareLarkMentionNode } from './mention-policy.js';
import { linkFieldContext } from './local-address-context.js';
import { withoutMessageSecrets, withoutNodeSecrets, withoutReplySecrets } from '../../core/guest-guard/secret-redaction.js';
import { executeWithLarkGate } from './api-gate.js';
import { getHostedProxyError } from './hosted/hosted-axios-adapter.js';
import { readMessageWithinContext } from './message-read-context.js';
import { ProtectedResultStore } from '../../services/protected-result-store.js';
import {
  LARK_CODE_APP_SCOPE_MISSING,
  LARK_CODE_CHAT_RATE_LIMITED,
  LARK_CODE_CONTACT_INVALID_PARAM,
  LARK_CODE_CONTACT_NO_SUCH_USER,
  LARK_CODE_CONTACT_NOT_VISIBLE,
  LARK_CODE_CROSS_APP_OPEN_ID,
  LARK_CODE_EPHEMERAL_DELETED,
  LARK_CODE_EPHEMERAL_NOT_GROUP,
  LARK_CODE_FREQUENCY_LIMITED,
  LARK_CODE_MESSAGE_DELETED,
  LARK_CODE_MESSAGE_INVISIBLE,
  LARK_CODE_MESSAGE_RECALL_EXPIRED,
  LARK_CODE_MESSAGE_UPDATE_EXPIRED,
  LARK_CODE_MESSAGE_WITHDRAWN,
  LARK_CODE_REACTION_TYPE_INVALID,
  LARK_CODE_USER_SCOPE_MISSING,
  LarkInvalidReactionError,
  ResourceDownloadRefusedError,
  ResourceAppTokenPermissionError,
  classifyLarkResourceRefusalCode,
  larkApiError,
  structuredLarkCode,
  classifyContactErrorCode,
  type DefinitiveContactErrorCode,
} from './lark-errors.js';
import { getVisibleThreadMessage, rememberVisibleThreadMessage } from './visible-thread-fallback.js';
import type { ChatContext } from '../../types.js';
import { downloadResourceWithRange, getResourceErrorCode, isResourceSizeLimitError, LARK_RESOURCE_SIZE_LIMIT_CODE, ResourceTooLargeError, type ResourceStream } from './resource-range-download.js';
import { fdWriteAll } from './async-fd.js';
import {
  bindCardKitSnapshotId,
  deleteCardSnapshot,
  deleteCardSnapshotElement,
  insertCardSnapshotElements,
  patchCardSnapshotElement,
  recordCardSnapshot,
  replaceCardSnapshotElement,
  updateCardSnapshotByCardId,
  updateCardSnapshotElementContent,
} from '../../dashboard/session-history-card-cache.js';
import { observeSessionHistoryLive } from '../../dashboard/session-history-live-bridge.js';

// larkGet lives in a dependency-free module so setup/owner-identity.ts (shared
// by every onboarding / allowedUsers write path) can use the same no-body GET
// without importing this whole client graph. Re-exported for existing callers.
import { larkGet, larkRequestDeadline, LarkCallTimeoutError, withLarkCallTimeout, type LarkRequestOptions } from './lark-get.js';
import {
  buildMessageListPartialGap,
  isAbortCancellationError,
  isRecoverableLaterPageError,
  runBoundedOptionalRead,
  type MessageListPartialRecovery,
  type RecoverableMessageListOptions,
} from './message-list-recovery.js';
import { parseThreadMessagePosition, threadPositionCache } from './thread-position-cache.js';
import { sessionHistoryThreadIdCache } from './session-history-thread-cache.js';
import { assertExistingAncestorWithinRoot, assertWithinRoot, prepareRealAttachmentRoot, writeViaRename, type DownloadDirGuard } from '../../core/attachment-write.js';
export { assertDownloadDirUnchanged, type DownloadDirGuard } from '../../core/attachment-write.js';
export { larkGet, type LarkRequestOptions };

/** One descending page contains the exact latest native topic position. */
export async function getLatestThreadPosition(larkAppId: string, threadId: string, options?: LarkRequestOptions): Promise<number | undefined> {
  if (!/^omt_[\w-]+$/.test(threadId)) return undefined;
  const res = await larkGet(getBotClient(larkAppId), '/open-apis/im/v1/messages', {
    container_id_type: 'thread', container_id: threadId, sort_type: 'ByCreateTimeDesc', page_size: 1,
  }, options);
  if (res?.code !== 0) throw larkApiError('get latest thread position', res);
  threadPositionCache.observeMessage(larkAppId, threadId, res.data?.items?.[0]?.message_id);
  return parseThreadMessagePosition(res.data?.items?.[0]?.thread_message_position);
}

/** Resolve a native topic id to its root message without scanning later replies.
 * The first ascending item is the root; any incomplete or contradictory shape
 * stays unresolved instead of guessing from another message in the topic. */
export async function getThreadRootMessageId(larkAppId: string, threadId: string, options?: LarkRequestOptions): Promise<string | undefined> {
  if (!/^omt_[\w-]+$/.test(threadId)) return undefined;
  const res = await larkGet(getBotClient(larkAppId), '/open-apis/im/v1/messages', {
    container_id_type: 'thread', container_id: threadId, sort_type: 'ByCreateTimeAsc', page_size: 1,
  }, options);
  if (res?.code !== 0) throw larkApiError('get thread root message', res);
  const item = res.data?.items?.[0];
  if (typeof item?.message_id !== 'string' || !/^om_[\w-]+$/.test(item.message_id)
    || item.thread_id !== threadId
    || (item.root_id !== undefined && item.root_id !== null && item.root_id !== '' && item.root_id !== item.message_id)) return undefined;
  return item.message_id;
}

// Cached lightweight Lark clients for all configured bots (for isInChat checks).
// Detached clients retain the redacting debug logger: probe misses are expected
// for other-tenant bots and must not splash Axios config into daemon logs.
let allBotClients: Array<{ appId: string; cliId: string; client: InstanceType<typeof Client> }> | null = null;
let allBotClientsFingerprint: string | null = null;

type AllBotProbeConfig = Pick<BotConfig,
  'larkAppId' | 'larkAppSecret' | 'cliId' | 'brand' | 'openApiBaseUrl' | 'clientAssertion' | 'larkTransport'
>;

export function loadAllBotClientConfigs(): AllBotProbeConfig[] {
  // Exclude apiOnly (core-only) and disabled slots from every Lark-client
  // consumer: neither owns a live Feishu connection. A disabled stub may also
  // carry an empty secret that makes detached client construction throw.
  const clientEligible = (c: { apiOnly?: boolean; disabled?: unknown }) =>
    c.apiOnly !== true && !isBotEntryDisabled(c);
  try {
    return loadBotConfigs().filter(clientEligible);
  } catch {
    // riff sandbox：没有 bots.json，只有经 env 合成注册进 registry 的 bot——
    // 降级用注册表里的配置，`botmux bots list` 等只读探测照常可用。
    return getAllBots().map((b) => b.config).filter(clientEligible);
  }
}

function getAllBotClients(opts: { refresh?: boolean } = {}) {
  if (!allBotClients || opts.refresh) {
    const cfgs = loadAllBotClientConfigs();
    // The strict stable-App resolver is an authorization boundary and must see
    // bots appended after this process started. Reload the controlled config on
    // every strict resolution, while retaining Client instances when the exact
    // credential/domain tuple is unchanged. Discovery callers keep the cheap
    // process cache.
    const fingerprint = JSON.stringify(cfgs.map(cfg => [
      cfg.larkAppId,
      cfg.cliId,
      cfg.larkTransport?.mode === 'hosted'
        ? JSON.stringify(cfg.larkTransport)
        : cfg.clientAssertion ? JSON.stringify(cfg.clientAssertion) : cfg.larkAppSecret,
      normalizeBrand(cfg.brand as any),
      sdkDomain(normalizeBrand(cfg.brand as any), cfg.openApiBaseUrl),
    ]));
    if (!allBotClients || allBotClientsFingerprint !== fingerprint) {
      allBotClients = cfgs.map((cfg) => ({
        appId: cfg.larkAppId,
        cliId: cfg.cliId,
        client: createDetachedLarkClient(cfg),
      }));
      allBotClientsFingerprint = fingerprint;
    }
  }
  return allBotClients;
}

/** Test seam for suites that replace the configured bot set at runtime. */
export function __testOnly_resetAllBotClients(): void {
  allBotClients = null;
  allBotClientsFingerprint = null;
  listBotsApiFailures.clear();
  chatBotMemberDisplayCache.clear();
  chatBotMemberDisplayFlights.clear();
}

/**
 * Find the first locally-configured (non-apiOnly) bot that is a member of
 * `chatId`, using quiet detached probe clients — so misses for
 * bots not in the chat don't splash AxiosError blobs to stdout/logs the way a
 * plain getBotClient()+isInChat loop does.
 *
 * Used by `bots invite`'s auto-add flow to pick a proxy bot already in the
 * target group (Feishu requires the adding app to be a member). Returns the
 * matching bot's appId+cliId, or null if none of our bots are in that chat.
 * `preferAppId` (e.g. the current session bot) is checked first.
 */
export async function findLocalBotInChat(
  chatId: string,
  preferAppId?: string,
): Promise<{ larkAppId: string; cliId: string } | null> {
  const clients = getAllBotClients();
  const ordered = [
    ...clients.filter((c) => c.appId === preferAppId),
    ...clients.filter((c) => c.appId !== preferAppId),
  ];
  for (const { appId, cliId, client } of ordered) {
    try {
      const res: any = await larkGet(client, `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members/is_in_chat`);
      if ((res.code === 0 || res.code === undefined) && res.data?.is_in_chat) {
        return { larkAppId: appId, cliId };
      }
    } catch {
      /* probe miss (other-tenant / no scope / not in chat) — quiet, try next */
    }
  }
  return null;
}

// ─── Error types ──────────────────────────────────────────────────────────────

/** Thrown when the target message has been withdrawn (Lark code 230011). */
export class MessageWithdrawnError extends Error {
  constructor(messageId: string) {
    super(`Message ${messageId} has been withdrawn`);
    this.name = 'MessageWithdrawnError';
  }
}

/**
 * Thrown when a message has passed Lark's 14-day edit window and can never be
 * PATCHed again (Lark code 230031). Unlike 230011 the message still exists —
 * only updates are rejected permanently, so callers must stop retrying and post
 * a fresh message rather than treating it as a transient failure.
 */
export class MessageUpdateExpiredError extends Error {
  constructor(messageId: string) {
    super(`Message ${messageId} can no longer be updated (past Lark's edit window)`);
    this.name = 'MessageUpdateExpiredError';
  }
}

/**
 * Re-exported from bot-registry (defined there to avoid an import cycle with
 * getBotClient). apiOnly bots throw this on any Feishu client request.
 */
export { LarkTransportDisabledError };
export {
  isLarkOutboundCancelledError,
  LarkOutboundCancelledError,
  type LarkOutboundCancelReason,
} from './outbound-cancel.js';
import { LarkOutboundCancelledError, wireRejectionMayHaveCommitted } from './outbound-cancel.js';

function snapshotBotClient(larkAppId: string, kind: 'client' | 'upload'): unknown {
  try {
    const bot = getBot(larkAppId);
    return kind === 'upload' ? bot?.uploadClient : bot?.client;
  } catch {
    return undefined;
  }
}

function assertBotClientCurrent(
  larkAppId: string,
  kind: 'client' | 'upload',
  expectedClient: unknown,
  op: string,
): void {
  assertLarkTransport(larkAppId, op);
  if (expectedClient === undefined || expectedClient === null) return;
  let currentClient: unknown;
  try {
    const bot = getBot(larkAppId);
    currentClient = kind === 'upload' ? bot?.uploadClient : bot?.client;
  } catch (err) {
    throw new LarkOutboundCancelledError(
      'bot_removed',
      `Lark bot ${larkAppId} is no longer registered during ${op}`,
      { cause: err },
    );
  }
  if (currentClient !== expectedClient) {
    throw new LarkOutboundCancelledError(
      'client_replaced',
      `Lark ${kind === 'upload' ? 'upload ' : ''}client for ${larkAppId} was replaced during ${op}`,
    );
  }
}

/** Bot-level transport gate: an apiOnly bot must never make an outbound Feishu
 * call. Called at the top of every write primitive. `op` names the primitive
 * for diagnostics. Read-only lookups (message detail, chat members) intentionally
 * do NOT call this — they are inert reads used by discovery, already filtered
 * elsewhere; only side-effecting writes are hard-gated here. Exported so other
 * modules with their OWN direct-Feishu implementations (e.g. doc-comment's
 * drive API) can enforce the same bot-level boundary from one definition. */
export function assertLarkTransport(larkAppId: string, op: string): void {
  let apiOnly = false;
  try {
    apiOnly = getBot(larkAppId).config.apiOnly === true;
  } catch {
    // Bot not registered (e.g. a synthetic id from a cross-daemon fallback):
    // leave the existing getBotClient error path to handle it, don't mask it.
    return;
  }
  if (apiOnly) throw new LarkTransportDisabledError(larkAppId, op);
}

/**
 * Thrown ONLY when a resource download genuinely needs (re-)authorization: no
 * usable User Token on disk, or the User Token was rejected as unauthorized
 * (HTTP 401). Callers gate the "/login" prompt on `instanceof` this — NOT on a
 * substring of the message — so an ordinary download failure (4xx/5xx for a
 * cross-tenant / card-image / withdrawn resource) is no longer misreported as
 * "missing User Token, please /login" even though a valid token was used.
 */
export class UserTokenMissingError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'UserTokenMissingError';
  }
}

/** Extract Lark error code from AxiosError or SDK error. */
export function getLarkErrorCode(err: any): number | undefined {
  return structuredLarkCode(err);
}

// 具名业务码的单一来源是 lark-errors.ts；此处再导出保持 client.ts 的老出口。
export { LARK_CODE_EPHEMERAL_NOT_GROUP, LARK_CODE_REACTION_TYPE_INVALID, LarkInvalidReactionError };
// Capability cache for the undocumented `/members/bots` endpoint. It prevents
// repeated hits while the tenant/gateway cannot serve the API, but per-request
// business errors (bad chat id, permission denial) must not poison other chats.
const LIST_BOTS_API_FAILURE_TTL_MS = 3 * 60 * 1000;
const listBotsApiFailures = new Map<string, { reason: string; expiresAt: number }>();

/**
 * Send a message to a chat.
 *
 * `uuid` is an optional opt-in dedupe token (Feishu IM uuid field, ≤ 50
 * chars, 1-hour TTL — see spike report §1.2).  When supplied, the Feishu
 * server returns the original message_id for repeat requests within TTL,
 * making the send idempotent.  Workflow runtime passes the attempt's
 * idempotencyKey here so retries don't re-send.  Callers that omit the param
 * still get a per-call generated token (see {@link dedupeUuid}) so api-gate
 * retries inside this call cannot post the message twice.
 */
export interface OutboundMessageOptions {
  singleAttempt?: boolean;
  /** Cap gate-internal retries for rate-limit responses (429 / 99991400 / 230020) without bypassing the token bucket or circuit breaker. */
  maxRateLimitRetries?: number;
  /** Optional abort signal checked before acquiring tokens, during gate/retry waits, and before fallbacks. */
  signal?: AbortSignal;
  /** Revalidate the frozen source immediately before every provider attempt. */
  beforeWrite?: (topicMessageLookup?: TopicMessageLookup) => void | Promise<void>;
  /** Invoked when a wire message POST/PATCH succeeds or fails with a commit-unknown outcome (never on deterministic 4xx/429/230050/230011 rejections). */
  onPossibleCommit?: () => void;
  onReplyRejected?: (error: unknown) => void;
  /** Exact native author, supplied only for model-authored public content. */
  groupContextAuthorOrigin?: GroupContextDeliveryBinding;
  /** The provider request is reconciling an already-attempted stable UUID.
   * Lark deduplicates the message, but the local outbound hook is a separate
   * side effect and must not be fired twice. */
  suppressHook?: boolean;
  /** Fence the distinct post-provider hook effect. A failure drops only the
   * hook because the Lark message has already been accepted and must not be
   * reported as failed (which would invite a duplicate retry). */
  beforeHook?: () => void | Promise<void>;
  /** Frozen protected origin used by read-isolated hook forwarding. */
  hookOrigin?: ManagedHookOrigin;
}

async function emitOutboundHookIfAllowed(
  options: OutboundMessageOptions | undefined,
  event: 'outbound.send' | 'outbound.reply',
  payload: Record<string, unknown>,
): Promise<void> {
  if (options?.suppressHook) return;
  try {
    await options?.beforeHook?.();
  } catch (err) {
    logger.warn(`Dropped ${event} hook after authority changed: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  if (options?.hookOrigin) {
    emitHookEvent(event, payload, { managedOrigin: options.hookOrigin });
  } else {
    emitHookEvent(event, payload);
  }
}

// Inside the API gate callback so rate-limit waits and retries cannot reuse
// an earlier available observation. Policy refusals are not provider failures.
const lookupWriteTopic: TopicMessageLookup = (appId, id) =>
  getMessageDetail(appId, id, { userCardContent: false, timeoutMs: 10000 });

export async function assertMessageWriteAllowed(
  larkAppId: string, messageId?: string, lookup: TopicMessageLookup = lookupWriteTopic,
): Promise<void> {
  if (getBot(larkAppId)?.config?.topicUnavailablePolicy !== 'stop') return;
  await assertMessageTopicAvailable(larkAppId, messageId, lookup);
}

/**
 * Read-only topic probe for callers that deliberately skip the visible banner
 * reply (quiet scheduled follow-ups) but must still preserve the legacy
 * withdrawn-root fallback. Never throws. `blocked` means the provider
 * definitively reports the root withdrawn/deleted; `unknown` covers check or
 * network failures whose state cannot be confirmed.
 */
export async function probeMessageTopicAvailability(
  larkAppId: string, messageId: string,
): Promise<'available' | 'blocked' | 'unknown'> {
  try {
    await assertMessageTopicAvailable(larkAppId, messageId, lookupWriteTopic);
    return 'available';
  } catch (err) {
    if (err instanceof TopicSendError && err.code === 'TOPIC_SEND_BLOCKED') return 'blocked';
    return 'unknown';
  }
}

function withdrawnWriteError(larkAppId: string, messageId: string): Error {
  return getBot(larkAppId)?.config?.topicUnavailablePolicy === 'stop'
    ? new TopicSendError('TOPIC_SEND_BLOCKED', `消息 ${messageId} 已撤回，停止发送；不要更换目标。`)
    : new MessageWithdrawnError(messageId);
}

async function recordPublishedGroupContext(larkAppId: string, data: any, body: string, msgType: string, chatId?: string,
  groupContextAuthorOrigin?: GroupContextDeliveryBinding,
  conversation?: import('../../services/group-context-runtime.js').GroupContextPublicationContext,
  replyTargetId?: string): Promise<void> {
  const groupId = chatId ?? data?.chat_id
    ?? (groupContextAuthorOrigin?.appId === larkAppId ? groupContextAuthorOrigin.chatId : undefined);
  if (typeof groupId !== 'string') return;
  const sharing = getGroupContextSettings(larkAppId, groupId);
  if (!sharing.enabled || sharing.mode === 'progress') return;
  try {
    // Lazy import avoids a parser/client initialization cycle and costs nothing
    // in the default-off path. Only successfully published group content enters.
    const { observePublishedGroupMessage } = await import('../../services/group-context-runtime.js');
    if (replyTargetId) {
      let target: import('../../services/group-context-store.js').GroupContextMessageRecord | undefined;
      try {
        const { getGroupContextMessage } = await import('../../services/group-context-store.js');
        target = getGroupContextMessage(larkAppId, groupId, replyTargetId);
      } catch { /* A missing local observation leaves the destination unknown. */ }
      const receiptThreadId = typeof data?.thread_id === 'string' && data.thread_id ? data.thread_id : undefined;
      const receiptRootId = typeof data?.root_id === 'string' && data.root_id ? data.root_id : undefined;
      const threadId = receiptThreadId ?? target?.threadId;
      // Omitting reply_in_thread inherits an existing topic. A starter may
      // retain its original main scope while now carrying native thread_id.
      // Historical main scope does not prove the current destination: someone
      // may have opened a topic since that observation. Await native evidence.
      const scope = threadId || target?.conversationScope === 'thread' || conversation?.conversationScope === 'thread'
        ? 'thread' : undefined;
      const targetMatches = !receiptThreadId || !target?.threadId || receiptThreadId === target.threadId;
      // Replying to a nested message does not make that message the root. Only
      // a known main message is safe to treat as a freshly created topic seed.
      const rootId = receiptRootId ?? (targetMatches
        ? target?.conversationScope === 'main' ? target.messageId
          : target?.threadId || target?.conversationScope === 'thread' ? target?.rootId : undefined
        : undefined);
      conversation = {
        ...(scope ? { conversationScope: scope } : {}),
        ...(scope === 'thread' && rootId ? { rootId } : {}),
        ...(threadId ? { threadId } : {}),
      };
    }
    const message = {
      ...data, chat_id: groupId, msg_type: msgType, body: { content: body },
      sender: { id: getBot(larkAppId)?.botOpenId ?? larkAppId, sender_type: 'app', sender_name: getBot(larkAppId)?.botName },
    };
    observePublishedGroupMessage(larkAppId, message, groupContextAuthorOrigin, conversation);
  } catch { logger.warn('[group-context] outbound observation failed; publication remains successful'); }
}

/**
 * Dedupe token for one logical send. The api-gate re-runs the whole closure on
 * 429/5xx/network errors, and a request that landed server-side before the
 * response was lost would be posted a second time. Generating the token OUTSIDE
 * the closure keeps it stable across gate retries so Feishu returns the original
 * message_id. Caller-supplied uuids win; the generated one is never exposed to hooks.
 */
const FEISHU_WIRE_UUID_PATTERN = /^[A-Za-z0-9_-]{1,50}$/;

function dedupeUuid(uuid?: string): string {
  if (!uuid || !uuid.trim()) return randomUUID();
  if (FEISHU_WIRE_UUID_PATTERN.test(uuid)) return uuid;
  return `u_${createHash('sha256').update(`botmux.lark.wire-uuid.v1\0${uuid}`, 'utf8').digest('hex').slice(0, 32)}`;
}

/** Durable automatic finals carry this host-owned marker across outbox waits.
 * Reuse the completed receipt before touching the provider or publication hooks. */
function protectedFinalReceipt(larkAppId: string, hookContext?: Record<string, unknown>): string | undefined {
  if (hookContext?.protectedFinal !== true || typeof hookContext.sessionId !== 'string'
    || typeof hookContext.turnId !== 'string') return undefined;
  const store = new ProtectedResultStore(config.session.dataDir);
  if (store.hasUncertainFinal(larkAppId, hookContext.sessionId, hookContext.turnId)) {
    throw new Error('protected_final_delivery_uncertain');
  }
  return store.completedFinal(larkAppId, hookContext.sessionId, hookContext.turnId)?.[0];
}

/** Pure local pre-gate lookup for an ALREADY completed protected final receipt.
 *  Returns the messageId when a completed final exists with no uncertain record;
 *  leaves pending/unknown records to be evaluated after `beforeWrite` (or
 *  immediately if `signal` is already aborted, so cancel/client-replace checks
 *  never mask either a completed local receipt or an uncertain final state). */
function protectedCompletedFinalReceiptBeforeGate(
  larkAppId: string,
  hookContext: Record<string, unknown> | undefined,
  signal?: AbortSignal,
): string | undefined {
  if (hookContext?.protectedFinal !== true || typeof hookContext.sessionId !== 'string'
    || typeof hookContext.turnId !== 'string') return undefined;
  const store = new ProtectedResultStore(config.session.dataDir);
  if (store.hasUncertainFinal(larkAppId, hookContext.sessionId, hookContext.turnId)) {
    let transportDisabled = false;
    try { transportDisabled = getBot(larkAppId).config.apiOnly === true; } catch { /* unregistered */ }
    if (signal?.aborted || transportDisabled) throw new Error('protected_final_delivery_uncertain');
    return undefined;
  }
  return store.completedFinal(larkAppId, hookContext.sessionId, hookContext.turnId)?.[0];
}

// First request body + delivery identity/binding observed per wire idempotency
// UUID. On an idempotent UUID replay the provider may return only the original
// message id (no body); the current attempt's body can differ and was never
// sent, so recover the body of the original delivery ONLY when the returned
// message id and the exact binding match. The key is scoped by
// app + operation + UUID because a UUID string is only idempotent within one
// app/API namespace. Entries expire at the provider idempotency window and are
// bounded to avoid unbounded growth.
interface OutboundBodyMemoEntry {
  body: string;
  messageId?: string;
  at: number;
  chatId?: string;
  rootMessageId?: string;
  sessionId?: string;
  msgType: string;
}
const outboundBodyByWireUuid = new Map<string, OutboundBodyMemoEntry>();
const OUTBOUND_BODY_MEMO_MAX = 2048;
// Feishu's uuid idempotency window is one hour; older memo entries cannot be
// trusted to describe a replay of the same delivery.
const OUTBOUND_BODY_MEMO_TTL_MS = 60 * 60 * 1000;

function outboundMemoKey(larkAppId: string, operation: 'send' | 'reply', wireUuid: string): string {
  return `${larkAppId}\u0000${operation}\u0000${wireUuid}`;
}

/** Test-isolation hook: clear the wire-UUID body/binding memo. */
export function resetOutboundBodyMemoForTest(): void {
  outboundBodyByWireUuid.clear();
}

interface WireBinding {
  chatId?: string;
  rootMessageId?: string;
  sessionId?: string;
  msgType: string;
}

interface WireReceipt {
  messageId?: string;
  chatId?: string;
  rootId?: string;
  content?: string;
}

interface WireDeliveryInput {
  larkAppId: string;
  operation: 'send' | 'reply';
  wireUuid: string;
  /** Whether the caller supplied a stable UUID (vs a fresh random one). */
  explicitUuid: boolean;
  requestBody: string;
  binding: WireBinding;
  receipt: WireReceipt;
  now?: number;
}

interface WireVerdict {
  /** Whether the history observation / card snapshot write is safe. */
  accept: boolean;
  /** Whether an interactive card snapshot may be written with verdict.content. */
  writeCard: boolean;
  /** Authoritative content to record (provider echo, memo body, or request). */
  content: string;
  messageId: string;
}

const WIRE_REJECT: WireVerdict = { accept: false, writeCard: false, content: '', messageId: '' };

function sameOutboundBinding(entry: OutboundBodyMemoEntry, current: WireBinding): boolean {
  // Every locator must match EXACTLY, including present-vs-missing. A memo field
  // that was absent on the original delivery but present on the retry is a
  // different binding (e.g. a non-thread reply retried inside a thread with a
  // new root) and must not inherit the original body.
  return entry.msgType === current.msgType
    && entry.chatId === current.chatId
    && entry.rootMessageId === current.rootMessageId
    && entry.sessionId === current.sessionId;
}

function evictOutboundMemoIfNeeded(key: string): void {
  while (outboundBodyByWireUuid.size > OUTBOUND_BODY_MEMO_MAX) {
    const oldest = outboundBodyByWireUuid.keys().next().value;
    if (oldest === undefined) break;
    outboundBodyByWireUuid.delete(oldest);
  }
  // Recency touch for an existing key.
  const entry = outboundBodyByWireUuid.get(key);
  if (entry) {
    outboundBodyByWireUuid.delete(key);
    outboundBodyByWireUuid.set(key, entry);
  }
}

/**
 * Decide whether a provider receipt for a wire-UUID call is a safe new
 * delivery, a confirmed same-delivery replay, or an ambiguous/cross-binding
 * replay that must not write foreign content or overwrite card snapshots.
 * This is the single gate used before both card-snapshot recording and the
 * history observation.
 */
function resolveWireDelivery(input: WireDeliveryInput): WireVerdict {
  const now = input.now ?? Date.now();
  const key = outboundMemoKey(input.larkAppId, input.operation, input.wireUuid);
  let entry = outboundBodyByWireUuid.get(key);
  if (entry && now - entry.at > OUTBOUND_BODY_MEMO_TTL_MS) {
    outboundBodyByWireUuid.delete(key);
    entry = undefined;
  }

  const { binding, receipt } = input;
  const messageId = receipt.messageId ?? '';

  // Authoritative receipt locators hard-conflict with the request target.
  if (receipt.chatId && binding.chatId && receipt.chatId !== binding.chatId) {
    return { ...WIRE_REJECT, messageId };
  }
  if (receipt.rootId && binding.rootMessageId && receipt.rootId !== binding.rootMessageId) {
    return { ...WIRE_REJECT, messageId };
  }

  const upsert = (body: string, id: string): WireVerdict => {
    outboundBodyByWireUuid.set(key, { body, messageId: id || undefined, at: now, ...binding });
    evictOutboundMemoIfNeeded(key);
    return { accept: true, writeCard: true, content: body, messageId: id };
  };

  if (entry) {
    if (!sameOutboundBinding(entry, binding)) {
      return { ...WIRE_REJECT, messageId };
    }
    // Same UUID but a different returned message id: never reuse the old body.
    // An echoed provider body is authoritative for the new id; without one we
    // cannot prove what the new message carries (the current request body may be
    // a changed retry), so fail closed instead of attributing an unverified body.
    if (entry.messageId && messageId && entry.messageId !== messageId) {
      if (receipt.content !== undefined) {
        return upsert(receipt.content, messageId);
      }
      return { ...WIRE_REJECT, messageId };
    }
    // Confirmed same-delivery replay. Provider echo is authoritative when given;
    // otherwise recover the original body. Do not overwrite a card snapshot with
    // the retry request body unless the provider echoed the card content.
    const content = receipt.content ?? entry.body;
    if (receipt.content !== undefined && receipt.content !== entry.body) {
      outboundBodyByWireUuid.set(key, { ...entry, body: receipt.content, at: now });
      evictOutboundMemoIfNeeded(key);
    }
    return {
      accept: true,
      writeCard: receipt.content !== undefined,
      content,
      messageId,
    };
  }

  // Cold memo (restart / LRU eviction). A verbatim echo of the body we
  // transmitted is our own content and is safe regardless of receipt locators.
  const verbatimEcho = receipt.content !== undefined && receipt.content === input.requestBody;
  // Every receipt-carriable locator the request specifies must be confirmed;
  // chat-only confirmation is insufficient when a root is required.
  const chatConfirmed = binding.chatId === undefined
    || (receipt.chatId !== undefined && receipt.chatId === binding.chatId);
  const rootConfirmed = binding.rootMessageId === undefined
    || (receipt.rootId !== undefined && receipt.rootId === binding.rootMessageId);
  const receiptConfirmsBinding = chatConfirmed && rootConfirmed;
  // sessionId is botmux-local routing context (not a Feishu locator that gates
  // reaction/card/media authorization); the WARM memo still compares it exactly.
  // A verbatim echo proves a fresh random-UUID send (the UUID is necessarily new)
  // and must NOT confirm a caller-stable UUID cold replay, whose returned message
  // id may belong to another chat/root even when the body text is identical.
  const verbatimNewSend = !input.explicitUuid && verbatimEcho;

  if (receipt.content !== undefined) {
    if (verbatimNewSend || receiptConfirmsBinding) {
      return upsert(receipt.content, messageId);
    }
    // Foreign provider echo whose binding is not fully confirmed: ambiguous
    // cross-binding replay -> fail closed.
    return { ...WIRE_REJECT, messageId };
  }

  // No provider content. A freshly generated random UUID is unique to this
  // invocation (the body is constant across any in-call gate retry), so the
  // request body is the genuine delivery. A caller-stable UUID with a cold memo
  // is different: it may be a post-restart / lost-response retry carrying a
  // CHANGED body, and matching chat/root only proves the destination, not that
  // this body was delivered. Without an echoed body or a warm memo we cannot
  // recover the original -> fail closed for the observation/card-write gate.
  if (!input.explicitUuid) {
    return upsert(input.requestBody, messageId);
  }
  return { ...WIRE_REJECT, messageId };
}

function observeOutboundHistoryMessage(
  larkAppId: string,
  chatId: string | undefined,
  messageId: string,
  body: string,
  msgType: string,
  data: any,
  hookContext?: Record<string, unknown>,
  rootMessageId?: string,
  wireUuid?: string,
  operation: 'send' | 'reply' = 'send',
  explicitUuid = false,
  verdict?: WireVerdict,
): void {
  try {
    const bot = getBot(larkAppId);
    const sessionId = typeof hookContext?.sessionId === 'string' ? hookContext.sessionId : undefined;
    const binding: WireBinding = { chatId, rootMessageId, sessionId, msgType };
    const providerContent = typeof data?.body?.content === 'string' && data.body.content.length > 0
      ? data.body.content
      : typeof data?.content === 'string' && data.content.length > 0
        ? data.content
        : undefined;

    const resolved = verdict
      ?? resolveWireDelivery({
        larkAppId,
        operation,
        wireUuid: wireUuid ?? '',
        explicitUuid,
        requestBody: body,
        binding,
        receipt: {
          messageId,
          chatId: typeof data?.chat_id === 'string' ? data.chat_id : undefined,
          rootId: typeof data?.root_id === 'string' ? data.root_id : undefined,
          content: providerContent,
        },
      });
    if (!resolved.accept) return;

    observeSessionHistoryLive({
      kind: 'message',
      source: 'outbound',
      larkAppId,
      ...(chatId ? { chatId } : {}),
      ...(rootMessageId ? { rootMessageId } : {}),
      ...(sessionId ? { sessionId } : {}),
      message: {
        ...data,
        message_id: messageId,
        ...(chatId ? { chat_id: chatId } : {}),
        msg_type: msgType,
        body: { content: resolved.content },
        sender: data?.sender ?? {
          id: bot?.botOpenId ?? larkAppId,
          sender_type: 'app',
          ...(bot?.botName ? { sender_name: bot.botName } : {}),
        },
      },
    });
  } catch { /* cache observation is strictly non-fatal */ }
}

type DirectMessageOptions = Pick<OutboundMessageOptions, 'beforeWrite' | 'onPossibleCommit' | 'signal'> & {
  /** Goes to the Bot's owner, who has to see exactly what they decide on. */
  toOwner?: true;
};

export async function sendMessage(
  larkAppId: string,
  chatId: string,
  content: string,
  msgType: string = 'text',
  uuid?: string,
  hookContext?: Record<string, unknown>,
  options?: OutboundMessageOptions & { onRootTopic?: (id: string) => void; requireExactText?: boolean },
): Promise<string> {
  const preCompleted = protectedCompletedFinalReceiptBeforeGate(larkAppId, hookContext, options?.signal);
  if (preCompleted) return preCompleted;
  assertLarkTransport(larkAppId, 'sendMessage');
  const expectedClient = snapshotBotClient(larkAppId, 'client');
  const approvedText = content;
  content = guardReplyFooterSessionName({ chatId }, content, msgType);
  content = prepareLocalAddressContent(content, msgType, linkFieldContext(larkAppId));
  if (!options?.requireExactText) content = withoutMessageSecrets(larkAppId, content, msgType);
  content = prepareLarkMentionContent(larkAppId, content, msgType);
  if (options?.requireExactText && (msgType !== 'text' || content !== approvedText)) throw new Error('approved_text_changed');
  const wireUuid = dedupeUuid(uuid);
  const explicitUuid = Boolean(uuid && uuid.trim());
  try {
    return await executeWithLarkGate(larkAppId, 'sendMessage', async (gateCtx) => {
      // A retry gets a new cache after the gate wait, never a previous attempt's
      // available result. Destination and source checks may share this lookup.
      const topicLookup = createTopicMessageLookupCache(lookupWriteTopic);
      if (options?.beforeWrite) await options.beforeWrite(topicLookup.lookup);
      // Local protected-final receipt/uncertainty takes precedence over cancel
      // or client-replacement checks: never mask an already-completed receipt
      // or an uncertain protected-final state behind AbortError / client_replaced.
      const completed = protectedFinalReceipt(larkAppId, hookContext);
      if (completed) {
        gateCtx.skipQuotaRecovery();
        return completed;
      }
      if (options?.signal?.aborted) {
        gateCtx.skipQuotaRecovery();
        throw new LarkOutboundCancelledError('aborted', 'Outbound message send aborted before dispatch', { cause: options.signal.reason });
      }
      try {
        assertBotClientCurrent(larkAppId, 'client', expectedClient, 'sendMessage');
      } catch (err) {
        gateCtx.skipQuotaRecovery();
        throw err;
      }
    const c = getBotClient(larkAppId);
    const body = msgType === 'text'
      ? JSON.stringify({ text: content })
      : msgType === 'interactive' ? stampBotmuxCallbackMarkers(content) : content;

    let res: any;
    try {
      res = await c.im.v1.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: msgType as any,
          content: body,
          uuid: wireUuid,
        },
      });
    } catch (err: any) {
      if (wireRejectionMayHaveCommitted(err)) options?.onPossibleCommit?.();
      if (getLarkErrorCode(err) === LARK_CODE_MESSAGE_WITHDRAWN) {
        throw withdrawnWriteError(larkAppId, chatId);
      }
      throw err;
    }

    if (res.code !== 0) {
      const apiErr = larkApiError('send message', res);
      if (wireRejectionMayHaveCommitted(apiErr)) options?.onPossibleCommit?.();
      if (res.code === LARK_CODE_MESSAGE_WITHDRAWN) throw withdrawnWriteError(larkAppId, chatId);
      throw apiErr;
    }
    options?.onPossibleCommit?.();

    const messageId = res.data?.message_id;
    if (!messageId) throw new Error('No message_id in response');
    threadPositionCache.markDirty(larkAppId, res.data?.thread_id);
    threadPositionCache.observeMessage(larkAppId, res.data?.thread_id, messageId);
    const sendRootId = typeof res.data?.root_id === 'string' ? res.data.root_id : undefined;
    const sendSessionId = typeof hookContext?.sessionId === 'string' ? hookContext.sessionId : undefined;
    const sendProviderContent = typeof res.data?.body?.content === 'string' && res.data.body.content.length > 0
      ? res.data.body.content
      : typeof res.data?.content === 'string' && res.data.content.length > 0 ? res.data.content : undefined;
    const verdict = resolveWireDelivery({
      larkAppId,
      operation: 'send',
      wireUuid,
      explicitUuid,
      requestBody: body,
      binding: { chatId, rootMessageId: sendRootId, sessionId: sendSessionId, msgType },
      receipt: {
        messageId,
        chatId: typeof res.data?.chat_id === 'string' ? res.data.chat_id : undefined,
        rootId: sendRootId,
        content: sendProviderContent,
      },
    });
    if (verdict.accept) {
      noteLarkDeliveryTarget(larkAppId, messageId, {
        mode: 'plain', chatId: typeof res.data?.chat_id === 'string' ? res.data.chat_id : chatId,
      });
    }
    // Only write the interactive card snapshot when the delivery is safe and the
    // resolved content is authoritative; an ambiguous replay must not overwrite
    // the original message's snapshot with the unsent retry card.
    if (msgType === 'interactive' && verdict.accept && verdict.writeCard) {
      recordCardSnapshot(messageId, verdict.content, { larkAppId, chatId });
    }
    observeOutboundHistoryMessage(
      larkAppId, chatId, messageId, body, msgType, res.data, hookContext,
      sendRootId, wireUuid, 'send', explicitUuid, verdict,
    );
    noteReplyFooterHomeMessage(chatId, messageId);
    logger.info(`Sent message ${messageId} to chat ${chatId}`);
    await recordPublishedGroupContext(larkAppId, res.data, body, msgType, chatId, options?.groupContextAuthorOrigin, { conversationScope: 'main' });
    await emitOutboundHookIfAllowed(options, 'outbound.send', {
        ...hookContext,
        larkAppId,
        chatId,
        messageId,
        msgType,
        uuid,
        content,
      });
    // Only expose the native topic of a confirmed root in this chat.
    if (options?.onRootTopic && verdict.accept && res.data?.chat_id === chatId
      && !res.data.parent_id && (!sendRootId || sendRootId === messageId)
      && isNativeTopicId(res.data.thread_id)) {
      options.onRootTopic(res.data.thread_id);
    }
    return messageId;
  }, {
    singleAttempt: options?.singleAttempt,
    ...(options?.signal ? { signal: options.signal } : {}),
    ...(options?.maxRateLimitRetries !== undefined ? { maxRateLimitRetries: options.maxRateLimitRetries } : {}),
  });
  } catch (err) {
    // If aborted during token-bucket / backoff wait after a protected final
    // completed or entered uncertain state locally, surface that local truth
    // instead of masking it behind AbortError.
    const lateReceipt = protectedFinalReceipt(larkAppId, hookContext);
    if (lateReceipt) return lateReceipt;
    throw err;
  }
}

/**
 * Reply to an existing message.  See {@link sendMessage} for the `uuid`
 * dedupe parameter — same semantics apply to replies (Feishu reply API
 * also accepts `uuid` and yields the same 1-hour idempotent return).  See
 * spike report §1.4 for the reply-specific test results, including the
 * cross-parent dedupe behavior that informs the inputHash design.
 */
export async function replyMessage(
  larkAppId: string,
  messageId: string,
  content: string,
  msgType: string = 'text',
  replyInThread: boolean = false,
  uuid?: string,
  hookContext?: Record<string, unknown>,
  options?: OutboundMessageOptions & { onAttemptStart?: () => void; requireExactText?: boolean },
): Promise<string> {
  const preCompleted = protectedCompletedFinalReceiptBeforeGate(larkAppId, hookContext, options?.signal);
  if (preCompleted) return preCompleted;
  assertLarkTransport(larkAppId, 'replyMessage');
  const expectedClient = snapshotBotClient(larkAppId, 'client');
  const approvedText = content;
  content = guardReplyFooterSessionName({ messageId }, content, msgType);
  content = prepareLocalAddressContent(content, msgType, linkFieldContext(larkAppId));
  if (!options?.requireExactText) content = withoutMessageSecrets(larkAppId, content, msgType);
  content = prepareLarkMentionContent(larkAppId, content, msgType);
  if (options?.requireExactText && (msgType !== 'text' || content !== approvedText)) throw new Error('approved_text_changed');
  const wireUuid = dedupeUuid(uuid);
  const explicitUuid = Boolean(uuid && uuid.trim());
  let callbackFailure: { error: unknown } | undefined;
  const onReplyRejected = (error: unknown): void => {
    try { options?.onReplyRejected?.(error); }
    catch (error) {
      callbackFailure = { error };
      throw new Error('reply rejection callback failed', { cause: error });
    }
  };
  try {
    return await executeWithLarkGate(larkAppId, 'replyMessage', async (gateCtx) => {
      options?.onAttemptStart?.();
      const topicLookup = createTopicMessageLookupCache(lookupWriteTopic);
      await assertMessageWriteAllowed(larkAppId, messageId, topicLookup.lookup);
      // The source/authority fence follows the awaited destination lookup.
      if (options?.beforeWrite) await options.beforeWrite(topicLookup.lookup);
      // Local protected-final receipt/uncertainty takes precedence over cancel
      // or client-replacement checks: never mask an already-completed receipt
      // or an uncertain protected-final state behind AbortError / client_replaced.
      const completed = protectedFinalReceipt(larkAppId, hookContext);
      if (completed) {
        gateCtx.skipQuotaRecovery();
        return completed;
      }
      if (options?.signal?.aborted) {
        gateCtx.skipQuotaRecovery();
        throw new LarkOutboundCancelledError('aborted', 'Outbound reply aborted before dispatch', { cause: options.signal.reason });
      }
      try {
        assertBotClientCurrent(larkAppId, 'client', expectedClient, 'replyMessage');
      } catch (err) {
        gateCtx.skipQuotaRecovery();
        throw err;
      }
    const c = getBotClient(larkAppId);
    const body = msgType === 'text'
      ? JSON.stringify({ text: content })
      : msgType === 'interactive' ? stampBotmuxCallbackMarkers(content) : content;

    const sendReply = (targetMessageId: string) => c.im.v1.message.reply({
      path: { message_id: targetMessageId },
      data: {
        msg_type: msgType as any,
        content: body,
        ...(replyInThread ? { reply_in_thread: true } : {}),
        uuid: wireUuid,
      },
    });

    let effectiveTargetId = messageId;
    let res: any;
    const tryFallbackForInvisibleRoot = async (): Promise<any | undefined> => {
      if (!replyInThread) return undefined;
      const fallbackId = getVisibleThreadMessage(larkAppId, messageId);
      if (!fallbackId || fallbackId === messageId) return undefined;
      logger.warn(
        `[lark] Reply target ${messageId} is invisible to bot (${LARK_CODE_MESSAGE_INVISIBLE}); `
        + `retrying in-thread reply via visible thread message ${fallbackId}`,
      );
      // Unconditional same-thread proof for the remembered anchor. The map is
      // rebuilt from event/session data and a stale or cross-chat entry must
      // never redirect a reply into another thread/group: legacy policy has no
      // pre-send guard, so verify the fallback's own root here for every
      // policy and fail closed on any mismatch or unreadable state.
      const fallbackDetail = await topicLookup.lookup(larkAppId, fallbackId);
      const fallbackItem = (fallbackDetail?.items ?? []).find(
        (item: { message_id?: string }) => item.message_id === fallbackId,
      ) as { deleted?: boolean; root_id?: string } | undefined;
      // Live Feishu message reads carry an explicit `deleted: false`; a missing
      // or non-boolean marker is an unconfirmed state and must fail closed,
      // matching readAvailableMessage's `deleted === false` contract.
      if (!fallbackItem || fallbackItem.deleted !== false || fallbackItem.root_id !== messageId) {
        throw new TopicSendError(
          'TOPIC_SEND_CHECK_FAILED',
          `回退消息 ${fallbackId} 不属于原话题 ${messageId} 或状态无法确认，停止发送；不要改发其他位置。`,
        );
      }
      await assertMessageWriteAllowed(larkAppId, fallbackId, topicLookup.lookup);
      // The fallback is a second real provider attempt: the beforeWrite source
      // authority fence must be revalidated immediately before it (its
      // contract covers every provider attempt, not just the first reply).
      await options?.beforeWrite?.(topicLookup.lookup);
      if (options?.signal?.aborted) {
        gateCtx.skipQuotaRecovery();
        throw new LarkOutboundCancelledError('aborted', 'Outbound reply aborted before invisible-root fallback', { cause: options.signal.reason });
      }
      try {
        assertBotClientCurrent(larkAppId, 'client', expectedClient, 'replyMessage');
      } catch (err) {
        gateCtx.skipQuotaRecovery();
        throw err;
      }
      effectiveTargetId = fallbackId;
      let retryRes: any;
      try {
        retryRes = await sendReply(fallbackId);
      } catch (retryErr: any) {
        if (wireRejectionMayHaveCommitted(retryErr)) options?.onPossibleCommit?.();
        onReplyRejected(retryErr);
        if (getLarkErrorCode(retryErr) === LARK_CODE_MESSAGE_WITHDRAWN) {
          throw withdrawnWriteError(larkAppId, fallbackId);
        }
        throw retryErr;
      }
      if (retryRes.code !== 0) {
        const retryError = larkApiError('reply message', retryRes);
        if (wireRejectionMayHaveCommitted(retryError)) options?.onPossibleCommit?.();
        onReplyRejected(retryError);
        if (retryRes.code === LARK_CODE_MESSAGE_WITHDRAWN) throw withdrawnWriteError(larkAppId, fallbackId);
        throw retryError;
      }
      options?.onPossibleCommit?.();
      return retryRes;
    };

    try {
      res = await sendReply(messageId);
    } catch (err: any) {
      if (wireRejectionMayHaveCommitted(err)) options?.onPossibleCommit?.();
      if (getLarkErrorCode(err) === LARK_CODE_MESSAGE_INVISIBLE) {
        const retried = await tryFallbackForInvisibleRoot();
        if (retried) res = retried;
      }
      if (!res) {
        onReplyRejected(err);
        if (getLarkErrorCode(err) === LARK_CODE_MESSAGE_WITHDRAWN) {
          throw withdrawnWriteError(larkAppId, messageId);
        }
        throw err;
      }
    }

    if (res.code !== 0) {
      if (res.code === LARK_CODE_MESSAGE_INVISIBLE) {
        const retried = await tryFallbackForInvisibleRoot();
        if (retried) res = retried;
      }
      if (res.code !== 0) {
        const error = larkApiError('reply message', res);
        if (wireRejectionMayHaveCommitted(error)) options?.onPossibleCommit?.();
        onReplyRejected(error);
        if (res.code === LARK_CODE_MESSAGE_WITHDRAWN) throw withdrawnWriteError(larkAppId, messageId);
        throw error;
      }
    }
    options?.onPossibleCommit?.();

    const replyId = res.data?.message_id;
    if (!replyId) throw new Error('No message_id in reply response');
    threadPositionCache.markDirty(larkAppId, res.data?.thread_id);
    threadPositionCache.observeMessage(larkAppId, res.data?.thread_id, replyId);
    if (replyInThread) {
      const threadRoot = typeof res.data?.root_id === 'string' && res.data.root_id ? res.data.root_id : messageId;
      rememberVisibleThreadMessage(larkAppId, threadRoot, replyId);
    }
    const replyChatId = typeof hookContext?.chatId === 'string' ? hookContext.chatId : res.data?.chat_id;
    const replyRootId = typeof res.data?.root_id === 'string' && res.data.root_id
      ? res.data.root_id
      : replyInThread ? messageId : undefined;
    const replySessionId = typeof hookContext?.sessionId === 'string' ? hookContext.sessionId : undefined;
    const replyProviderContent = typeof res.data?.body?.content === 'string' && res.data.body.content.length > 0
      ? res.data.body.content
      : typeof res.data?.content === 'string' && res.data.content.length > 0 ? res.data.content : undefined;
    const replyVerdict = resolveWireDelivery({
      larkAppId,
      operation: 'reply',
      wireUuid,
      explicitUuid,
      requestBody: body,
      binding: { chatId: replyChatId, rootMessageId: replyRootId, sessionId: replySessionId, msgType },
      receipt: {
        messageId: replyId,
        chatId: typeof res.data?.chat_id === 'string' ? res.data.chat_id : undefined,
        rootId: typeof res.data?.root_id === 'string' ? res.data.root_id : undefined,
        content: replyProviderContent,
      },
    });
    if (replyVerdict.accept) {
      const actualChatId = typeof res.data?.chat_id === 'string' ? res.data.chat_id
        : typeof replyChatId === 'string' ? replyChatId : undefined;
      noteLarkDeliveryTarget(larkAppId, replyId, replyInThread
        ? { mode: 'thread', rootMessageId: replyRootId ?? messageId, ...(actualChatId ? { chatId: actualChatId } : {}) }
        : { mode: 'quote', rootMessageId: effectiveTargetId, ...(actualChatId ? { chatId: actualChatId } : {}) });
    }
    if (msgType === 'interactive' && replyVerdict.accept && replyVerdict.writeCard) {
      recordCardSnapshot(replyId, replyVerdict.content, {
        larkAppId,
        // Use the resolved chat (hookContext or provider receipt); without a
        // hookContext the provider-returned chat_id is the only binding.
        ...(typeof replyChatId === 'string' && replyChatId ? { chatId: replyChatId } : {}),
      });
    }
    observeOutboundHistoryMessage(
      larkAppId,
      replyChatId,
      replyId,
      body,
      msgType,
      { ...res.data, parent_id: effectiveTargetId },
      hookContext,
      replyRootId,
      wireUuid,
      'reply',
      explicitUuid,
      replyVerdict,
    );
    noteReplyFooterHomeReply(effectiveTargetId, replyId, typeof res.data?.chat_id === 'string' ? res.data.chat_id : undefined);
    if (effectiveTargetId !== messageId) noteReplyFooterHomeReply(messageId, replyId);
    logger.info(`Replied ${replyId} to message ${effectiveTargetId} [msgType=${msgType}, replyInThread=${replyInThread}]`);
    await recordPublishedGroupContext(larkAppId, { ...res.data, parent_id: effectiveTargetId }, body, msgType,
      typeof hookContext?.chatId === 'string' ? hookContext.chatId : undefined, options?.groupContextAuthorOrigin,
      replyInThread ? { conversationScope: 'thread' } : {}, effectiveTargetId);
    await emitOutboundHookIfAllowed(options, 'outbound.reply', {
        ...hookContext,
        larkAppId,
        messageId,
        replyId,
        msgType,
        replyInThread,
        uuid,
        content,
      });
    return replyId;
  }, {
    singleAttempt: options?.singleAttempt,
    ...(options?.signal ? { signal: options.signal } : {}),
    ...(options?.maxRateLimitRetries !== undefined ? { maxRateLimitRetries: options.maxRateLimitRetries } : {}),
  }).catch(error => {
    throw callbackFailure ? callbackFailure.error : error;
  });
  } catch (err) {
    if (!callbackFailure) {
      const lateReceipt = protectedFinalReceipt(larkAppId, hookContext);
      if (lateReceipt) return lateReceipt;
    }
    throw err;
  }
}

export type MessageUrgentMode = 'app' | 'sms' | 'phone';

/**
 * Buzz one or more users about a message sent by this bot.
 *
 * `app` is the ordinary in-app Buzz. SMS/phone use separate endpoints, scopes,
 * and tenant quota. Callers should therefore require an explicit mode for the
 * latter two and must not retry the primary message when this follow-up fails.
 */
export async function urgentMessage(
  larkAppId: string,
  messageId: string,
  userOpenIds: string[],
  mode: MessageUrgentMode = 'app',
  requestOptions?: LarkRequestOptions,
): Promise<void> {
  assertLarkTransport(larkAppId, 'urgentMessage');
  await assertMessageWriteAllowed(larkAppId, messageId);
  const recipients = [...new Set(userOpenIds.map(id => id.trim()).filter(Boolean))];
  if (recipients.length === 0) throw new Error('Urgent message requires at least one user open_id');

  const c = getBotClient(larkAppId);
  const res: any = await (c as any).request({
    method: 'PATCH',
    url: `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/urgent_${mode}`,
    params: { user_id_type: 'open_id' },
    data: { user_id_list: recipients },
    ...larkRequestDeadline(requestOptions),
  });
  if (res?.code !== 0 && res?.code !== undefined) {
    throw larkApiError(`urgent message (${mode})`, res, '');
  }
  logger.info(`Urgent ${mode} sent for message ${messageId} to ${recipients.length} user(s)`);
}

/**
 * Forward an existing message into another chat (im.v1.message.forward).
 *
 * Unlike send/reply this carries the ORIGINAL message over verbatim — sender
 * name, message type and all — which is the only faithful way to replay a
 * non-text seed (image / file / 合并转发消息) into a different chat: those
 * bodies cannot be re-created from an event payload, only pointed at.
 *
 * Used by session-group birth to make the freshly-created group
 * self-explaining: the DM that spawned it is forwarded in as the group's first
 * message, so the conversation carries its own origin instead of a
 * "（非文本消息）" placeholder.
 *
 * Emits no outbound hook (same as {@link sendUserMessage}): the hook event
 * union is closed and a forward is not one of its members.
 */
/** Merge up to 100 original messages using Lark's native forwarding API. */
export async function mergeForwardMessages(larkAppId: string, messageIds: string[], chatId: string, uuid?: string): Promise<{ messageId: string; invalidMessageIds: string[] }> {
  assertLarkTransport(larkAppId, 'mergeForwardMessages');
  if (!messageIds.length || messageIds.length > 100) throw new Error('Merge forwarding requires 1–100 messages');
  const wireUuid = dedupeUuid(uuid);
  return executeWithLarkGate(larkAppId, 'mergeForwardMessages', async () => {
    for (const id of messageIds) await assertMessageWriteAllowed(larkAppId, id);
    const response = await getBotClient(larkAppId).im.v1.message.mergeForward({
      params: { receive_id_type: 'chat_id', uuid: wireUuid },
      data: { receive_id: chatId, message_id_list: messageIds },
    });
    if (response.code !== 0) throw larkApiError('merge forward messages', response);
    const messageId = response.data?.message?.message_id;
    if (!messageId) throw new Error('No message_id in merge forward response');
    return { messageId, invalidMessageIds: response.data?.invalid_message_id_list ?? [] };
  });
}

export async function forwardMessage(
  larkAppId: string,
  messageId: string,
  chatId: string,
  uuid?: string,
): Promise<string> {
  return (await forwardMessageReceipt(larkAppId, messageId, { type: 'chat_id', id: chatId }, uuid)).messageId;
}

export async function forwardMessageReceipt(
  larkAppId: string, messageId: string, receiver: { type: 'open_id' | 'chat_id'; id: string }, uuid?: string,
  options?: LarkRequestOptions & Pick<OutboundMessageOptions, 'beforeWrite'>,
): Promise<{
  messageId: string;
  chatId?: string;
  messageType?: string;
  content?: string;
  mentions?: Array<{ key: string; name: string; id: string; id_type: string }>;
}> {
  assertLarkTransport(larkAppId, 'forwardMessage');
  const wireUuid = dedupeUuid(uuid);
  return executeWithLarkGate(larkAppId, 'forwardMessage', async () => {
    await assertMessageWriteAllowed(larkAppId, messageId);
    await options?.beforeWrite?.();
    const c = getBotClient(larkAppId);
    let res: any;
    try {
      const params = { receive_id_type: receiver.type, uuid: wireUuid };
      const data = { receive_id: receiver.id };
      res = options
        ? await c.request({ method: 'POST', url: `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/forward`,
          params, data, ...larkRequestDeadline(options) })
        : await c.im.v1.message.forward({ path: { message_id: messageId }, params, data });
    } catch (err: any) {
      if (getLarkErrorCode(err) === LARK_CODE_MESSAGE_WITHDRAWN) {
        throw withdrawnWriteError(larkAppId, messageId);
      }
      throw err;
    }

    if (res.code !== 0) {
      if (res.code === LARK_CODE_MESSAGE_WITHDRAWN) throw withdrawnWriteError(larkAppId, messageId);
      throw larkApiError('forward message', res);
    }

    const forwardedId = res.data?.message_id;
    if (!forwardedId) throw new Error('No message_id in forward response');
    logger.info(`Forwarded message ${messageId} to ${receiver.type} as ${forwardedId}`);
    return { messageId: forwardedId, chatId: res.data.chat_id, messageType: res.data.msg_type,
      content: res.data.body?.content, mentions: res.data.mentions };
  }, options?.signal ? { signal: options.signal } : undefined);
}

export async function addReaction(larkAppId: string, messageId: string, emojiType: string): Promise<string> {
  assertLarkTransport(larkAppId, 'addReaction');
  return executeWithLarkGate(larkAppId, 'addReaction', async () => {
    await assertMessageWriteAllowed(larkAppId, messageId);
    const c = getBotClient(larkAppId);
    let res: any;
    try {
      res = await (c as any).im.v1.messageReaction.create({
        path: { message_id: messageId },
        data: { reaction_type: { emoji_type: emojiType } },
      });
    } catch (err: any) {
      if (getLarkErrorCode(err) === LARK_CODE_REACTION_TYPE_INVALID) {
        const httpStatus = err?.response?.status ?? err?.status;
        const larkMsg = err?.response?.data?.msg ?? err?.msg;
        throw new LarkInvalidReactionError(emojiType, {
          larkMsg: typeof larkMsg === 'string' ? larkMsg : undefined,
          httpStatus: typeof httpStatus === 'number' ? httpStatus : undefined,
        });
      }
      throw err;
    }
    if (res.code !== 0) {
      if (res.code === LARK_CODE_REACTION_TYPE_INVALID) {
        throw new LarkInvalidReactionError(emojiType, {
          larkMsg: typeof res.msg === 'string' ? res.msg : undefined,
        });
      }
      throw larkApiError('add reaction', res);
    }
    const reactionId = res.data?.reaction_id;
    logger.info(`Added reaction ${emojiType} (${reactionId}) to message ${messageId}`);
    return reactionId ?? '';
  });
}

export async function removeReaction(larkAppId: string, messageId: string, reactionId: string): Promise<void> {
  assertLarkTransport(larkAppId, 'removeReaction');
  return executeWithLarkGate(larkAppId, 'removeReaction', async () => {
    const c = getBotClient(larkAppId);
    const res = await (c as any).im.v1.messageReaction.delete({
      path: { message_id: messageId, reaction_id: reactionId },
    });
    if (res.code !== 0) {
      throw larkApiError('remove reaction', res);
    }
    logger.info(`Removed reaction ${reactionId} from message ${messageId}`);
  });
}

export interface LarkMessageReactionItem {
  reactionId?: string;
  emojiType: string;
  operatorId?: string;
  operatorType?: string;
  actionTime?: string;
}

export interface LarkMessageReactionList {
  items: LarkMessageReactionItem[];
  /** False when the bounded fetch stopped before the provider's final page. */
  reactionsComplete: boolean;
}

/**
 * List emoji reactions on a message via `im.v1.messageReaction.list` (routed
 * through `larkGet` to avoid empty-GET-body 411s). Caps at 2 pages (100 items)
 * so high-traffic reactions never stall history rendering. The completeness
 * bit is part of the result: aggregate counts alone cannot reveal truncation.
 */
export async function listMessageReactions(
  larkAppId: string,
  messageId: string,
  options?: LarkRequestOptions,
): Promise<LarkMessageReactionList> {
  assertLarkTransport(larkAppId, 'listMessageReactions');
  const c = getBotClient(larkAppId);
  const items: LarkMessageReactionItem[] = [];
  let pageToken: string | undefined;
  let reactionsComplete = true;
  const MAX_PAGES = 2;
  for (let page = 0; page < MAX_PAGES; page++) {
    options?.signal?.throwIfAborted();
    const res = await larkGet(
      c,
      `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`,
      {
        page_size: 50,
        user_id_type: 'open_id',
        ...(pageToken ? { page_token: pageToken } : {}),
      },
      options,
    );
    if (res?.code !== 0) {
      throw larkApiError('list message reactions', res);
    }
    for (const raw of res.data?.items ?? []) {
      const emojiType = typeof raw?.reaction_type?.emoji_type === 'string'
        ? raw.reaction_type.emoji_type.trim()
        : '';
      if (!emojiType) continue;
      items.push({
        ...(typeof raw?.reaction_id === 'string' ? { reactionId: raw.reaction_id } : {}),
        emojiType,
        ...(typeof raw?.operator?.operator_id === 'string' ? { operatorId: raw.operator.operator_id } : {}),
        ...(typeof raw?.operator?.operator_type === 'string' ? { operatorType: raw.operator.operator_type } : {}),
        ...(typeof raw?.action_time === 'string' ? { actionTime: raw.action_time } : {}),
      });
    }
    if (!res.data?.has_more) break;
    const nextPageToken = res.data?.page_token;
    if (!nextPageToken || page === MAX_PAGES - 1) {
      reactionsComplete = false;
      break;
    }
    pageToken = nextPageToken;
  }
  return { items, reactionsComplete };
}

/**
 * Resolve a user's tenant-stable `union_id` from their app-scoped `open_id`.
 * Used by cross-daemon owner checks (e.g. /relay --create peer migrate)
 * to compare identities across bot namespaces — open_id alone is
 * app-scoped, so two daemons looking at the same physical user see
 * different open_ids.
 *
 * Best-effort: returns null on API failure / missing scope / empty
 * response, so callers can fall back to other identity strategies
 * instead of failing the whole flow.
 */
export async function resolveUnionIdFromOpenId(
  larkAppId: string,
  openId: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const c = getBotClient(larkAppId);
  try {
    const res = await larkGet(c, `/open-apis/contact/v3/users/${encodeURIComponent(openId)}`, {
      user_id_type: 'open_id',
    }, signal ? { signal } : undefined);
    if (res?.code !== 0) {
      logger.debug(`[union_id] resolve failed for ${openId.substring(0, 12)}: code=${res?.code} msg=${res?.msg ?? ''}`);
      return null;
    }
    const unionId: string | undefined = res?.data?.user?.union_id;
    return unionId ?? null;
  } catch (err) {
    logger.debug(`[union_id] resolve threw for ${openId.substring(0, 12)}: ${err instanceof Error ? err.message : err}`);
    return null;
  }
}

export type UnionIdLookup =
  | { status: 'resolved'; unionId: string }
  | { status: 'unavailable' }
  | { status: 'retryable'; error: string; /** 飞书业务码（如限频 99991400），供上层保留结构化分类。 */ code?: number };

/** Strict open_id → union_id lookup for durable admission decisions. */
export async function resolveUnionIdFromOpenIdStrict(
  larkAppId: string,
  openId: string,
): Promise<UnionIdLookup> {
  const c = getBotClient(larkAppId);
  try {
    const res = await larkGet(c, `/open-apis/contact/v3/users/${encodeURIComponent(openId)}`, {
      user_id_type: 'open_id',
    });
    const unionId = typeof res?.data?.user?.union_id === 'string'
      ? res.data.user.union_id.trim()
      : '';
    if (res?.code === 0 && unionId) return { status: 'resolved', unionId };
    if (res?.code === 0 || classifyContactErrorCode(res?.code)
        || res?.code === LARK_CODE_APP_SCOPE_MISSING
        || res?.code === LARK_CODE_USER_SCOPE_MISSING) {
      return { status: 'unavailable' };
    }
    return {
      status: 'retryable',
      error: `Lark union_id lookup failed: code=${res?.code ?? 'unknown'}`,
      ...(typeof res?.code === 'number' ? { code: res.code } : {}),
    };
  } catch (error) {
    let code = getLarkErrorCode(error);
    // 裸 HTTP 429 可能没有飞书业务码（网关 / 限流层直接拒绝）。把它归入频控业务码，
    // 否则上层包装成普通 Error 后 isLarkFrequencyLimited 既读不到 code 也读不到 status，
    // 会把限频误降级成单群失败、继续扫描后续群。
    if (code === undefined && larkHttpStatus(error) === 429) code = LARK_CODE_FREQUENCY_LIMITED;
    if (classifyContactErrorCode(code)
        || code === LARK_CODE_APP_SCOPE_MISSING
        || code === LARK_CODE_USER_SCOPE_MISSING) {
      return { status: 'unavailable' };
    }
    return {
      status: 'retryable',
      error: `Lark union_id lookup failed: ${error instanceof Error ? error.message : String(error)}`,
      ...(typeof code === 'number' ? { code } : {}),
    };
  }
}

/** 从 axios / SDK / 裸 Error 形态里取 HTTP 状态码（与 isLarkFrequencyLimited 同口径）。 */
function larkHttpStatus(error: unknown): number | undefined {
  const e = error as { response?: { status?: number; statusCode?: number }; status?: number; statusCode?: number } | null | undefined;
  return e?.response?.status ?? e?.response?.statusCode ?? e?.status ?? e?.statusCode;
}

/** 用户资料（名字+头像）查询缓存：key = appId:idType:id。字符串值 = 确定性
 *  负结果的类别（跨应用/不可见/无效 id），每次查都会失败，别反复打 API。
 *  瞬时失败（网络/频控/服务端 40003）不缓存——下次调用应当重试，负缓存瞬时
 *  错误会把合法用户长期钉成「查不到」。分类器在零依赖的 lark-errors.ts，
 *  body 与 throw 两种返回形状共用同一口径。 */
type DefinitiveProfileMiss = DefinitiveContactErrorCode;
const userProfileCache = new Map<string, { name: string; avatarUrl?: string; unionId?: string } | DefinitiveProfileMiss>();
const USER_PROFILE_CACHE_MAX = 1000;

export type UserProfileLookup =
  | { status: 'ok'; profile: { name: string; avatarUrl?: string; unionId?: string } }
  /** Definitive: the open_id belongs to another app (99992361). */
  | { status: 'cross_app' }
  /** Definitive: outside this app's contact visibility scope (41050). */
  | { status: 'not_visible' }
  /** Definitive: no such user / malformed id (41012 / 40001). */
  | { status: 'invalid_id' }
  /** Transient: network / rate limit / server error — retry may succeed. */
  | { status: 'error' };

/**
 * 严格版用户资料查询：按原因区分确定性失败（跨应用/不可见/无效 id）与瞬时
 * 失败。需要据此做决策的调用方（如替身对象解析——误把瞬时失败当跨应用会引导
 * 用户删掉合法配置）用这个；只要 best-effort 名字的调用方用 {@link getUserProfile}。
 */
export async function getUserProfileStrict(
  larkAppId: string,
  userId: string,
  idType: 'open_id' | 'union_id' = 'open_id',
  requestOptions?: LarkRequestOptions,
  options: { useCache?: boolean } = {},
): Promise<UserProfileLookup> {
  const useCache = options.useCache !== false;
  const key = `${larkAppId}:${idType}:${userId}`;
  const hit = useCache ? userProfileCache.get(key) : undefined;
  if (hit !== undefined) return typeof hit === 'string' ? { status: hit } : { status: 'ok', profile: hit };
  let out: UserProfileLookup;
  try {
    const c = getBotClient(larkAppId);
    const res = await larkGet(c, `/open-apis/contact/v3/users/${encodeURIComponent(userId)}`, {
      user_id_type: idType,
    }, requestOptions);
    const u = res?.code === 0 ? res?.data?.user : null;
    if (u?.name) {
      out = {
        status: 'ok',
        profile: {
          name: String(u.name),
          avatarUrl: u.avatar?.avatar_72 ?? u.avatar?.avatar_240 ?? undefined,
          ...(typeof u.union_id === 'string' && u.union_id.trim()
            ? { unionId: u.union_id.trim() }
            : {}),
        },
      };
    } else {
      const miss = res?.code === 0 ? 'not_visible' : classifyContactErrorCode(res?.code);
      if (miss) out = { status: miss };
      else {
        logger.debug(`[user-profile] lookup transient code for ${userId.substring(0, 12)}: ${res?.code} ${res?.msg ?? ''}`);
        out = { status: 'error' };
      }
    }
  } catch (err) {
    // 非 2xx 走这里（Axios throw）——先提业务码再定性，别把跨应用当瞬时错误。
    const miss = classifyContactErrorCode(getLarkErrorCode(err));
    if (miss) out = { status: miss };
    else {
      logger.debug(`[user-profile] lookup threw for ${userId.substring(0, 12)}: ${err instanceof Error ? err.message : err}`);
      out = { status: 'error' };
    }
  }
  if (useCache && out.status !== 'error') {
    if (userProfileCache.size >= USER_PROFILE_CACHE_MAX) userProfileCache.clear();
    userProfileCache.set(key, out.status === 'ok' ? out.profile : out.status);
  }
  return out;
}

/**
 * Best-effort 拉用户资料（名字 + 头像 URL）。拿不到（缺 scope / 不在可见
 * 范围 / 网络错误）返回 null，调用方自行回退占位。
 */
export async function getUserProfile(
  larkAppId: string,
  userId: string,
  idType: 'open_id' | 'union_id' = 'open_id',
  requestOptions?: LarkRequestOptions,
): Promise<{ name: string; avatarUrl?: string } | null> {
  const r = await getUserProfileStrict(larkAppId, userId, idType, requestOptions);
  return r.status === 'ok' ? r.profile : null;
}

/**
 * Best-effort 判断一个 open_id 是否为「真人」（通讯录里查得到 user）。
 *
 * - code 0 且返回 user 对象 → 确定是真人 → true
 * - 查不到 / 报错 → false。这一类同时覆盖两种情况：①bot（应用不在通讯录，必然查不到）；
 *   ②本 app 缺 `contact:user.base:readonly` 读权限（这时真人也会查不到）。
 *
 * 用途：花名册（observed-bots-store）只应收 bot，不收真人——真人混进去会污染
 * `<available_bots>` 误导模型。调用方语义统一为「只在 NOT-confirmed-human 时登记」：
 *   - 有 contact 读权限（常态）→ 真人被准确剔除，登记得干净；
 *   - 缺权限 / 查询瞬时失败（降级）→ 一律按非真人放行登记。对 /introduce 这本就「全部登记」，
 *     无回退损失；但对 /grant 自动登记这条**新增**路径，降级时真人会被误登记——这是个新增
 *     的（窄）污染面，靠 `contact:user.base:readonly` 已是 critical scope、启动自检缺失即 DM
 *     管理员来收敛，不是「与现状等价」。若要彻底消除需区分 permission/network 与 user-not-found
 *     错误码（user-not-found 才判 bot），属后续增强。
 */
export async function isHumanOpenId(larkAppId: string, openId: string): Promise<boolean> {
  const c = getBotClient(larkAppId);
  try {
    const res = await larkGet(c, `/open-apis/contact/v3/users/${encodeURIComponent(openId)}`, {
      user_id_type: 'open_id',
    });
    return res?.code === 0 && !!res?.data?.user;
  } catch (err) {
    logger.debug(`[isHuman] lookup threw for ${openId.substring(0, 12)}: ${err instanceof Error ? err.message : err}`);
    return false;
  }
}

export async function sendUserMessage(
  larkAppId: string,
  openId: string,
  content: string,
  msgType: string = 'text',
  uuid?: string,
  requestOptions?: LarkRequestOptions,
  options?: DirectMessageOptions,
): Promise<string> {
  return (await sendUserMessageReceipt(larkAppId, openId, content, msgType, uuid, requestOptions, options)).messageId;
}

export async function sendUserMessageReceipt(
  larkAppId: string,
  openId: string,
  content: string,
  msgType = 'text',
  uuid?: string,
  requestOptions?: LarkRequestOptions,
  options?: DirectMessageOptions,
): Promise<{ messageId: string; chatId?: string }> {
  assertLarkTransport(larkAppId, 'sendUserMessage');
  const expectedClient = snapshotBotClient(larkAppId, 'client');
  content = guardReplyFooterSessionName({ userOpenId: openId }, content, msgType);
  content = prepareLocalAddressContent(content, msgType, linkFieldContext(larkAppId));
  if (!options?.toOwner) content = withoutMessageSecrets(larkAppId, content, msgType);
  content = prepareLarkMentionContent(larkAppId, content, msgType);
  const wireUuid = dedupeUuid(uuid);
  const gateSignal = options?.signal ?? requestOptions?.signal;
  return executeWithLarkGate(
    larkAppId,
    'sendUserMessage',
    async (gateCtx) => {
      // The permission proof must follow every gate wait, including retries.
      if (options?.beforeWrite) await options.beforeWrite();
      if (gateSignal?.aborted) {
        gateCtx.skipQuotaRecovery();
        throw new LarkOutboundCancelledError('aborted', 'Outbound DM aborted before dispatch', { cause: gateSignal.reason });
      }
      try {
        assertBotClientCurrent(larkAppId, 'client', expectedClient, 'sendUserMessage');
      } catch (err) {
        gateCtx.skipQuotaRecovery();
        throw err;
      }
      const c = getBotClient(larkAppId);
      // Stamp callback-button ownership markers on interactive DMs too: this is the
      // FIFTH card egress surface (config / write-link / substitute / overload / …
      // cards all DM their callback buttons through here). Without it a peer bot
      // reading such a DM via history flattens the buttons into its prompt, and —
      // worse — a future botmux DM button with a new action would leak past the
      // parser's legacy wordlist. Shared `body` feeds BOTH branches below (plain
      // create + deadline request), so one stamp covers both. Same total-function
      // contract as send/reply/ephemeral/update: any JSON anomaly returns unchanged.
      const body = msgType === 'text'
        ? JSON.stringify({ text: content })
        : msgType === 'interactive' ? stampBotmuxCallbackMarkers(content) : content;
      const data = {
        receive_id: openId,
        msg_type: msgType as any,
        content: body,
        uuid: wireUuid,
      };

      let res: any;
      try {
        res = requestOptions
          ? await c.request({
            method: 'POST',
            url: '/open-apis/im/v1/messages',
            params: { receive_id_type: 'open_id' },
            data,
            ...larkRequestDeadline(requestOptions),
          })
          : await c.im.v1.message.create({
            params: { receive_id_type: 'open_id' },
            data,
          });
      } catch (err) {
        if (wireRejectionMayHaveCommitted(err)) options?.onPossibleCommit?.();
        throw err;
      }

      if (res.code !== 0) {
        const apiErr = larkApiError('send user message', res);
        if (wireRejectionMayHaveCommitted(apiErr)) options?.onPossibleCommit?.();
        throw apiErr;
      }
      options?.onPossibleCommit?.();

      const messageId = res.data?.message_id;
      if (!messageId) throw new Error('No message_id in response');
      threadPositionCache.markDirty(larkAppId, res.data?.thread_id);
      threadPositionCache.observeMessage(larkAppId, res.data?.thread_id, messageId);
      logger.info(`Sent DM ${messageId} to user ${openId}`);
      return { messageId, chatId: res.data?.chat_id };
    },
    gateSignal ? { signal: gateSignal } : undefined,
  );
}

export async function getChatInfo(larkAppId: string, chatId: string): Promise<{ userCount: number; botCount: number }> {
  const c = getBotClient(larkAppId);
  const res = await larkGet(c, `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`);
  if (res.code !== 0) {
    throw larkApiError('get chat info', res);
  }
  // user_count excludes bots, only real users; bot_count is the bot member count.
  return {
    userCount: Number(res.data?.user_count ?? 0),
    botCount: Number(res.data?.bot_count ?? 0),
  };
}

export interface ChatReadOnlyMetadata {
  name: string | null;
  description: string | null;
  chatMode: 'group' | 'topic' | 'p2p';
  external: boolean;
  userCount?: number;
  botCount?: number;
}

/** Strict current-chat metadata for the host-owned read-only MCP tool. Unlike
 * the cached best-effort name/mode helpers, missing scope or an unclassifiable
 * response is an error and can never be mistaken for an empty/internal chat. */
export async function getChatReadOnlyMetadata(larkAppId: string, chatId: string): Promise<ChatReadOnlyMetadata> {
  const res = await larkGet(getBotClient(larkAppId), `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`);
  if (res.code !== 0) throw larkApiError('get read-only chat metadata', res);
  const rawMode = String(res.data?.chat_mode ?? '').toLowerCase();
  const rawMessageType = String(res.data?.group_message_type ?? '').toLowerCase();
  const chatMode = rawMode === 'p2p' ? 'p2p'
    : rawMode === 'topic' || rawMessageType === 'thread' ? 'topic'
      : rawMode === 'group' ? 'group' : undefined;
  if (!chatMode || typeof res.data?.external !== 'boolean') throw new Error('chat_read_only_metadata_unknown');
  const count = (value: unknown): number | undefined => {
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
  };
  const name = String(res.data?.name ?? '').trim();
  const description = String(res.data?.description ?? '').trim();
  const userCount = count(res.data?.user_count), botCount = count(res.data?.bot_count);
  return {
    name: name || null,
    description: description || null,
    chatMode,
    external: res.data.external,
    ...(userCount !== undefined ? { userCount } : {}),
    ...(botCount !== undefined ? { botCount } : {}),
  };
}

export interface ChatUserMember {
  openId: string;
  name?: string;
}

/** Best-effort 单成员查询只缓存很短时间：申请与审批相邻调用共享结果，群成员变更也不会长期滞留。 */
const CHAT_USER_MEMBER_LOOKUP_CACHE_TTL_MS = 30_000;
const CHAT_USER_MEMBER_LOOKUP_PAGE_CAP = 20;
const CHAT_USER_MEMBER_LOOKUP_CACHE_MAX = 1000;
const chatUserMemberLookupCache = new Map<string, { member: ChatUserMember | null; expiresAt: number }>();

function cacheChatUserMemberLookup(key: string, member: ChatUserMember | null): void {
  if (chatUserMemberLookupCache.size >= CHAT_USER_MEMBER_LOOKUP_CACHE_MAX) chatUserMemberLookupCache.clear();
  chatUserMemberLookupCache.set(key, { member, expiresAt: Date.now() + CHAT_USER_MEMBER_LOOKUP_CACHE_TTL_MS });
}

/**
 * 在群成员列表中查一个 open_id，命中即停止翻页。该接口只受 im:chat 约束，不受
 * contact/v3/users 的应用通讯录可见范围（41050）影响；返回列表也永不包含 bot，
 * 因此命中同时是「当前群里的真人」证明。未命中/失败都不是 bot 证明。
 *
 * 结果短缓存 30 秒（含完整翻页后的未命中），避免申请卡与回调高频重复扫描；API 错误、
 * 畸形分页和 2000 人页上限不缓存，调用方按 unknown 降级，绝不能据此登记 observed-bots。
 */
export async function findChatUserMember(
  larkAppId: string,
  chatId: string,
  openId: string,
): Promise<ChatUserMember | null> {
  if (!openId) return null;
  const cacheKey = `${larkAppId}:${chatId}:${openId}`;
  const cached = chatUserMemberLookupCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.member;

  const c = getBotClient(larkAppId);
  let pageToken: string | undefined;
  const usedTokens = new Set<string>();
  for (let page = 0; page < CHAT_USER_MEMBER_LOOKUP_PAGE_CAP; page++) {
    const res = await larkGet(c, `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members`, {
      member_id_type: 'open_id',
      page_size: '100',
      ...(pageToken ? { page_token: pageToken } : {}),
    });
    if (res?.code !== 0) throw larkApiError('find chat user member', res);
    const items = res.data?.items;
    if (!Array.isArray(items)) throw new Error(`find chat user member: page ${page + 1} has no items array`);
    for (const item of items) {
      if (item?.member_id !== openId) continue;
      const name = typeof item?.name === 'string' && item.name.trim() ? item.name.trim() : undefined;
      const member = { openId, ...(name ? { name } : {}) };
      cacheChatUserMemberLookup(cacheKey, member);
      return member;
    }
    const hasMore = res.data?.has_more;
    if (typeof hasMore !== 'boolean') throw new Error(`find chat user member: page ${page + 1} has no boolean has_more`);
    if (!hasMore) {
      cacheChatUserMemberLookup(cacheKey, null);
      return null;
    }
    const next = res.data?.page_token;
    if (typeof next !== 'string' || !next || usedTokens.has(next)) {
      throw new Error(`find chat user member: page ${page + 1} has a missing or repeated page_token`);
    }
    usedTokens.add(next);
    pageToken = next;
  }
  throw new Error(`find chat user member: page cap reached before ${openId.substring(0, 12)} was found`);
}

/** Test-only cache reset; production invalidation is the short TTL above. */
export function _clearChatUserMemberLookupCacheForTest(): void {
  chatUserMemberLookupCache.clear();
}

/**
 * List a chat's user members with app-scoped open_ids and optional display
 * names, paginating until exhausted. Names support exact unique mention lookup.
 * Used by the 主动开工 场景① gate to check whether any of the bot's allowedUsers
 * is a member of a chat the bot was just added to. Open_ids are app-scoped, so
 * the result is only comparable against the SAME bot's resolvedAllowedUsers.
 *
 * Throws on API failure (e.g. missing `im:chat`/member-read scope) so the
 * caller can decide how to degrade — it does NOT swallow errors, because a
 * silent empty list would look like "no allowedUser present" and wrongly
 * suppress auto-start. For the same reason it also throws when the member list
 * exceeds the page cap (>2000 members) and is still `has_more`: a silently
 * truncated list would make members past the cap look like "not in the chat"
 * (wrong-answer fail-open), so a truncation is surfaced as an error instead.
 */
export async function listChatUserMembers(larkAppId: string, chatId: string): Promise<ChatUserMember[]> {
  const c = getBotClient(larkAppId);
  const members: ChatUserMember[] = [];
  let pageToken: string | undefined;
  let truncated = false;
  // Hard page cap as a runaway guard (100 members/page × 20 = 2000 members).
  for (let page = 0; page < 20; page++) {
    const params: Record<string, string> = { member_id_type: 'open_id', page_size: '100' };
    if (pageToken) params.page_token = pageToken;
    const res = await larkGet(c, `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members`, params);
    if (res.code !== 0) {
      throw larkApiError('list chat members', res);
    }
    for (const it of (res.data?.items ?? [])) {
      const id = it?.member_id;
      if (typeof id === 'string' && id) {
        const name = typeof it?.name === 'string' && it.name.trim() ? it.name.trim() : undefined;
        members.push({ openId: id, ...(name ? { name } : {}) });
      }
    }
    if (!res.data?.has_more || !res.data?.page_token) break;
    pageToken = res.data.page_token;
    // Hit the cap with more pages remaining → the list is incomplete. Fail
    // closed rather than return a truncated list (see docstring).
    if (page === 19) truncated = true;
  }
  if (truncated) {
    throw new Error(
      `Chat ${chatId} has more than 2000 members; member list truncated at the page cap. ` +
      `Refusing to return an incomplete list (would misjudge members past the cap as "not in chat").`,
    );
  }
  return members;
}

/** Exactly one bounded member page for the host-owned current-chat reader.
 * Unlike the exhaustive roster scanners, this never walks the whole group. */
export async function listChatUserMembersPage(
  larkAppId: string,
  chatId: string,
  options: { limit?: number; pageToken?: string } = {},
): Promise<{ members: ChatUserMember[]; nextPageToken?: string }> {
  const requested = options.limit ?? 50;
  if (!Number.isInteger(requested) || requested < 1) throw new Error('invalid_member_limit');
  if (options.pageToken !== undefined && (!options.pageToken || options.pageToken.length > 2048)) {
    throw new Error('invalid_member_page_token');
  }
  const res = await larkGet(getBotClient(larkAppId), `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members`, {
    member_id_type: 'open_id',
    page_size: String(Math.min(requested, 100)),
    ...(options.pageToken ? { page_token: options.pageToken } : {}),
  });
  if (res.code !== 0) throw larkApiError('list read-only chat members', res);
  if (!Array.isArray(res.data?.items) || typeof res.data?.has_more !== 'boolean') {
    throw new Error('list read-only chat members: malformed page');
  }
  const members: ChatUserMember[] = [];
  for (const item of res.data.items) {
    const openId = item?.member_id;
    if (typeof openId !== 'string' || !openId) continue;
    const name = typeof item?.name === 'string' && item.name.trim() ? item.name.trim() : undefined;
    members.push({ openId, ...(name ? { name } : {}) });
  }
  if (!res.data.has_more) return { members };
  const nextPageToken = res.data?.page_token;
  if (typeof nextPageToken !== 'string' || !nextPageToken || nextPageToken.length > 2048 || nextPageToken === options.pageToken) {
    throw new Error('list read-only chat members: invalid next page token');
  }
  return { members, nextPageToken };
}

export async function isBotInChat(larkAppId: string, chatId: string): Promise<boolean> {
  assertLarkTransport(larkAppId, 'isBotInChat');
  return executeWithLarkGate(larkAppId, 'isBotInChat', async () => {
    const response = await larkGet(getBotClient(larkAppId), `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members/is_in_chat`);
    if (response.code !== 0 || typeof response.data?.is_in_chat !== 'boolean') throw larkApiError('check bot membership', response);
    return response.data.is_in_chat;
  });
}

/** Strict membership probe for a configured bot, including another daemon's bot. */
export async function isConfiguredBotInChat(larkAppId: string, chatId: string): Promise<boolean> {
  assertLarkTransport(larkAppId, 'isConfiguredBotInChat');
  // Each daemon registers only its own bot. Use the existing credential-aware
  // probe cache without registering another daemon's bot in this process.
  const entry = getAllBotClients({ refresh: true }).find(bot => bot.appId === larkAppId);
  if (!entry) throw new Error(`Bot not configured for Lark: ${larkAppId}`);
  return executeWithLarkGate(larkAppId, 'isConfiguredBotInChat', async () => {
    const response = await larkGet(
      entry.client,
      `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members/is_in_chat`,
      {},
      // Probe clients do not inherit the registry client's axios timeout.
      { timeoutMs: LARK_REQUEST_TIMEOUT_MS },
    );
    if (response.code !== 0 || typeof response.data?.is_in_chat !== 'boolean') throw larkApiError('check bot membership', response);
    return response.data.is_in_chat;
  });
}

export async function listChatMemberOpenIds(larkAppId: string, chatId: string): Promise<string[]> {
  return (await listChatUserMembers(larkAppId, chatId)).map(member => member.openId);
}

/** Pages {@link findCurrentChatUserMembers} reads before giving up (100/page). */
export const CURRENT_CHAT_USER_MEMBER_PAGE_CAP = 100;

/** The member list was still `has_more` at the page cap with someone unconfirmed. */
export class ChatMemberListTooLargeError extends Error {
  constructor(chatId: string) {
    super(
      `Chat ${chatId} has more than ${CURRENT_CHAT_USER_MEMBER_PAGE_CAP * 100} members; `
      + 'could not read the member list to the end to rule anyone out',
    );
    this.name = 'ChatMemberListTooLargeError';
  }
}

/**
 * Authorization-grade: which of `openIds` are current human members of the
 * chat, per `larkAppId`'s live `/members` list (app-scoped open_ids; the list
 * never contains bots). Stops paging as soon as everyone is found — a row in
 * any live page proves membership — but only rules someone out after reading
 * the list to the end. Anything that would make the list look shorter than it
 * is throws instead: an API error, a page without an `items` array, a
 * non-boolean `has_more`, `has_more` without a fresh page token (missing or
 * already used), or hitting the page cap ({@link ChatMemberListTooLargeError}).
 * Unlike {@link listChatUserMembers} it never returns a silently partial list.
 */
export async function findCurrentChatUserMembers(
  larkAppId: string,
  chatId: string,
  openIds: readonly string[],
): Promise<Set<string>> {
  if (openIds.length === 0) return new Set();
  const c = getBotClient(larkAppId);
  return scanChatMemberPages(chatId, openIds, pageToken => larkGet(
    c,
    `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members`,
    { member_id_type: 'open_id', page_size: '100', ...(pageToken ? { page_token: pageToken } : {}) },
  ));
}

/** The paging rules of {@link findCurrentChatUserMembers}, over any page source. */
export async function scanChatMemberPages(
  chatId: string,
  openIds: readonly string[],
  fetchPage: (pageToken: string | undefined) => Promise<any>,
): Promise<Set<string>> {
  const wanted = new Set(openIds);
  const found = new Set<string>();
  if (wanted.size === 0) return found;
  const usedTokens = new Set<string>();
  let pageToken: string | undefined;
  for (let page = 0; page < CURRENT_CHAT_USER_MEMBER_PAGE_CAP; page++) {
    const res = await fetchPage(pageToken);
    if (res?.code !== 0) throw larkApiError('list chat members', res);
    const items = res.data?.items;
    if (!Array.isArray(items)) throw new Error(`list chat members: page ${page + 1} has no items array`);
    for (const it of items) {
      const id = it?.member_id;
      if (typeof id === 'string' && wanted.has(id)) found.add(id);
    }
    if (found.size === wanted.size) return found;
    const hasMore = res.data?.has_more;
    if (typeof hasMore !== 'boolean') throw new Error(`list chat members: page ${page + 1} has no boolean has_more`);
    if (!hasMore) return found;
    const next = res.data?.page_token;
    if (typeof next !== 'string' || !next) {
      throw new Error(`list chat members: page ${page + 1} has more members but no page_token`);
    }
    if (usedTokens.has(next)) throw new Error(`list chat members: page ${page + 1} repeats an earlier page_token`);
    usedTokens.add(next);
    pageToken = next;
  }
  throw new ChatMemberListTooLargeError(chatId);
}

/**
 * Resolve a chat's display name (the user-facing group title). Returns `null`
 * on any failure (chatId is unknown to this bot, network error, bot not in
 * chat etc.) — callers should fall back to displaying the raw chatId so the
 * UI degrades gracefully rather than rendering "undefined". For p2p chats the
 * returned name may be an empty string; treat that as "no display name" and
 * also fall back. */
export async function getChatName(
  larkAppId: string,
  chatId: string,
  options?: LarkRequestOptions,
): Promise<string | null> {
  try {
    const c = getBotClient(larkAppId);
    const res = await larkGet(c, `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`, {}, options);
    if (res.code !== 0) return null;
    const name = String(res.data?.name ?? '').trim();
    return name.length > 0 ? name : null;
  } catch {
    return null;
  }
}

/**
 * 获取入群自动开工所需的群上下文。群模式、群名和群描述来自同一次
 * chat.get，失败时保留 unavailable，避免把读取失败误判成字段为空。
 */
export async function getChatContext(larkAppId: string, chatId: string): Promise<ChatContext> {
  const unavailable: ChatContext = {
    chatId,
    name: null,
    description: null,
    mode: 'unknown',
    fetchStatus: 'unavailable',
  };
  try {
    const c = getBotClient(larkAppId);
    const res = await larkGet(c, `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`);
    if (res.code !== 0) {
      logger.warn(`getChatContext(${chatId}) failed: ${res.msg} (code: ${res.code})`);
      return unavailable;
    }

    const rawMode = String(res.data?.chat_mode ?? '').toLowerCase();
    const rawGmt = String(res.data?.group_message_type ?? '').toLowerCase();
    let mode: ChatMode | 'unknown';
    if (rawMode === 'p2p') mode = 'p2p';
    else if (rawMode === 'topic' || rawGmt === 'thread') mode = 'topic';
    else if (rawMode === 'group') mode = 'group';
    else mode = 'unknown';

    if (mode !== 'unknown') {
      chatModeCache.set(`${larkAppId}::${chatId}`, { mode, cachedAt: Date.now(), strict: true });
    } else {
      logger.warn(`getChatContext(${chatId}) unrecognized chat_mode='${rawMode}'`);
    }

    const name = String(res.data?.name ?? '').trim();
    const description = String(res.data?.description ?? '').trim();
    return {
      chatId,
      name: name || null,
      description: description || null,
      mode,
      fetchStatus: 'ok',
    };
  } catch (err: any) {
    logger.warn(`getChatContext(${chatId}) errored: ${err?.message ?? err}`);
    return unavailable;
  }
}

/**
 * One-shot fetch of both the chat's display name AND its mode (普通群 /
 * 话题群 / p2p) — saves a duplicate API call when the caller wants both
 * (the /relay picker needs name for display and mode for the type tag).
 * Falls back to `{ name: null, mode: 'group' }` on any error, mirroring
 * getChatMode's safer-default behaviour.
 *
 * Cached per (appId, chatId) for 5 minutes — the /relay picker re-renders
 * on every select / paginate / search click, and without the cache each
 * click would fire N parallel chat.get API calls (one per unique source
 * chat) which the user perceives as a loading spinner. Mirrors the TTL
 * cache `getChatMode` already has. */
interface ChatInfoCacheEntry { name: string | null; mode: ChatMode; cachedAt: number }
// Bounded: keyed per (appId, chatId); TTL handles freshness on read, the cap
// stops the entry count growing with every distinct chat the bot ever touches.
const chatInfoCache = new BoundedMap<string, ChatInfoCacheEntry>(1000);
const CHAT_INFO_TTL_MS = 5 * 60 * 1000;
const chatInfoInFlight = new Map<string, Promise<Pick<ChatInfoCacheEntry, 'name' | 'mode'>>>();

function cachedChatInfo(key: string) {
  const cached = chatInfoCache.get(key);
  return cached && Date.now() - cached.cachedAt < CHAT_INFO_TTL_MS ? cached : undefined;
}

export function getCachedChatName(appId: string, chatId: string): string | undefined {
  return cachedChatInfo(`${appId}::${chatId}`)?.name ?? undefined;
}

export async function getChatNameAndMode(
  larkAppId: string,
  chatId: string,
): Promise<{ name: string | null; mode: ChatMode }> {
  const cacheKey = `${larkAppId}::${chatId}`;
  const cached = cachedChatInfo(cacheKey);
  if (cached) return { name: cached.name, mode: cached.mode };
  const active = chatInfoInFlight.get(cacheKey);
  if (active) return active;
  const request = fetchChatNameAndMode(larkAppId, chatId);
  chatInfoInFlight.set(cacheKey, request);
  try {
    const info = await request;
    chatInfoCache.set(cacheKey, { ...info, cachedAt: Date.now() });
    return info;
  } finally {
    chatInfoInFlight.delete(cacheKey);
  }
}

async function fetchChatNameAndMode(larkAppId: string, chatId: string) {
  let name: string | null = null;
  let mode: ChatMode = 'group';
  try {
    const c = getBotClient(larkAppId);
    const res = await larkGet(c, `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`);
    if (res.code === 0) {
      const raw = String(res.data?.name ?? '').trim();
      name = raw.length > 0 ? raw : null;
      const rawMode = String(res.data?.chat_mode ?? '').toLowerCase();
      const rawType = String(res.data?.chat_type ?? '').toLowerCase();
      const rawGmt = String(res.data?.group_message_type ?? '').toLowerCase();
      // Same classification as getChatMode — keep in sync.
      if (rawType === 'p2p') mode = 'p2p';
      else if (rawMode === 'topic' || rawGmt === 'thread') mode = 'topic';
      else mode = 'group';
    }
  } catch {
    /* keep safe defaults */
  }
  return { name, mode };
}

/** Lark chat-mode classification used by botmux to decide session scope:
 *   - 'topic'  → 话题群: every top-level message becomes a new thread, so
 *                botmux always uses thread-scope sessions. Two underlying
 *                Lark shapes collapse into this:
 *                  * chat_mode='topic' (rare; creation-time classification)
 *                  * group_message_type='thread' (the toggle Lark clients
 *                    expose as "话题/聊天" — flips on the fly, chat_mode stays
 *                    'group'). This is the common case for user-converted
 *                    话题群.
 *   - 'group'  → 普通群: top-level messages stay top-level, so botmux uses
 *                chat-scope by default; user-initiated threads still get
 *                their own thread-scope sessions
 *   - 'p2p'    → direct message: equivalent to 普通群 from a routing
 *                perspective (chat-scope by default) */
export type ChatMode = 'group' | 'topic' | 'p2p';

type ChatModeResolveResult =
  | { mode: ChatMode }
  | { mode: 'unknown'; failure: 'api' | 'unrecognized' | 'transport' | 'unexpected' };

// System/network error codes that mean the request never reached a definitive
// answer. Used both for the structured `.code` (and wrapped `cause.code`) and
// for codes embedded in a plain Error message (some layers drop `.code` and keep
// only e.g. `read ECONNRESET` in the message text).
const CHAT_MODE_TRANSPORT_CODES = new Set([
  'ECONNABORTED',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EPIPE',
  'ENOTFOUND',
  'ERR_NETWORK',
]);
const CHAT_MODE_TRANSPORT_CODE_IN_MESSAGE_RE = new RegExp(
  `\\b(?:${[...CHAT_MODE_TRANSPORT_CODES].join('|')}|UND_ERR_[A-Z0-9_]+)\\b`,
  'i',
);
const CHAT_MODE_UNDICI_CODE_RE = /^UND_ERR_[A-Z0-9_]+$/;

/** One structured code layer (top-level `.code` or a wrapped `cause.code`). */
function isTransientTransportCode(code: unknown): code is string {
  if (typeof code !== 'string') return false;
  const upper = code.toUpperCase();
  return CHAT_MODE_TRANSPORT_CODES.has(upper) || CHAT_MODE_UNDICI_CODE_RE.test(upper);
}

/** One error layer in a wrapping chain (top-level error or a `cause`). */
type ChatModeErrorLayer = {
  name?: unknown;
  code?: unknown;
  status?: unknown;
  message?: unknown;
  response?: { status?: unknown } | null;
  cause?: unknown;
};

/** Walk an error's `cause` chain (bounded against cycles). The SDK/axios can
 *  wrap the transport failure, so every signal is checked on every layer: a
 *  non-transient outer layer (e.g. outer HTTP 400) must not mask a transient
 *  inner layer (5xx / timeout name / reset code / disconnect text). */
function chatModeErrorLayers(error: unknown): ChatModeErrorLayer[] {
  const layers: ChatModeErrorLayer[] = [];
  let current: unknown = error;
  for (let depth = 0; current && depth < 6; depth++) {
    const layer = current as ChatModeErrorLayer;
    layers.push(layer);
    current = layer.cause;
  }
  return layers;
}

function isTransientChatModeTransportError(error: unknown): boolean {
  const layers = chatModeErrorLayers(error);
  if (layers.some(layer => layer?.name === 'LarkCallTimeoutError' || layer?.name === 'TimeoutError')) {
    return true;
  }
  // HTTP 5xx (e.g. 502/503/504 gateway errors) on ANY layer are transient
  // infrastructure failures, distinct from an HTTP 200 response carrying a
  // non-zero Lark business code (classified as failure='api'). Checking every
  // status rather than the first numeric one keeps an outer 4xx from masking an
  // inner 5xx.
  if (layers.some(layer => {
    const statuses = [layer?.response?.status, layer?.status];
    return statuses.some(status => typeof status === 'number' && status >= 500 && status < 600);
  })) {
    return true;
  }
  // Check EVERY code layer: a non-transport outer code (e.g. axios
  // ERR_BAD_REQUEST) must not mask a transient inner cause code
  // (ECONNRESET / UND_ERR_SOCKET). Structured codes and message tokens share
  // the same transient-code definition.
  if (layers.some(layer => isTransientTransportCode(layer?.code))) return true;
  for (const layer of layers) {
    const message = String(layer?.message ?? '');
    if (CHAT_MODE_TRANSPORT_CODE_IN_MESSAGE_RE.test(message)) return true;
    if (/timeout|timed out|network error|connection (?:timed out|reset|refused|closed)|socket hang up|socket disconnected|fetch failed/.test(message.toLowerCase())) {
      return true;
    }
  }
  return false;
}

/** `strict` records provenance: true only when the mode came from a successful
 *  chat.get classification (getChatModeStrict / getChatContext). Lenient
 *  getChatMode fallbacks are not cached, so callers that need proof (e.g. the
 *  substitute-card write gate) never treat a failed lookup as a confirmed
 *  flat group. */
const chatModeCache = new BoundedMap<string, { mode: ChatMode; cachedAt: number; strict: boolean }>(1000);
const CHAT_MODE_TTL_MS = 5 * 60 * 1000; // 5 min — chat_mode can change when a group is converted to topic mode

/**
 * In-flight strict lookups keyed by (appId, chatId). Concurrent callers and
 * overlapping events share one request. The entry is dropped on settlement;
 * serial stages of one durable event instead retain a ChatModeEventAttempt until
 * that event's consumer ends, so a settled failure never becomes a global
 * negative cache.
 */
const chatModeInFlight = new Map<string, Promise<ChatModeResolveResult>>();

/**
 * Hit chat.get directly and classify the outcome. Concurrent callers for the
 * same (appId, chatId) share one in-flight lookup. Returns `'unknown'` with a
 * failure category (`api` / `unrecognized` / `transport` / `unexpected`) when
 * the chat type can't be confirmed — it does NOT guess `'group'`. Always
 * queries the API (no cache read), but populates the shared cache on success so
 * a following {@link getChatMode} hits it. The category lets the lenient
 * {@link getChatMode} distinguish a reusable transport failure from a definitive
 * API/parse rejection.
 */
function resolveChatModeStrict(larkAppId: string, chatId: string): Promise<ChatModeResolveResult> {
  const key = `${larkAppId}::${chatId}`;
  const existing = chatModeInFlight.get(key);
  if (existing) return existing;
  const pending = resolveChatModeStrictOnce(larkAppId, chatId).finally(() => {
    if (chatModeInFlight.get(key) === pending) chatModeInFlight.delete(key);
  });
  chatModeInFlight.set(key, pending);
  return pending;
}

async function resolveChatModeStrictOnce(larkAppId: string, chatId: string): Promise<ChatModeResolveResult> {
  try {
    const c = getBotClient(larkAppId);
    const res = await larkGet(c, `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`);
    if (res.code !== 0) {
      logger.warn(`getChatModeStrict(${chatId}) failed: ${res.msg} (code: ${res.code})`);
      return { mode: 'unknown', failure: 'api' };
    }
    // 'p2p' (single chat) lives in chat_mode, NOT chat_type. chat_type is the
    // group's visibility (public/private) and is undefined for p2p — checking it
    // for 'p2p' never matches, so a DM would fall through to 'group'.
    const rawMode = String(res.data?.chat_mode ?? '').toLowerCase();
    // group_message_type is the actual "is this a 话题群" signal. The Lark
    // client UI lets users flip a chat between flat mode and topic mode at any
    // time — that toggle writes group_message_type ('chat' ↔ 'thread'), NOT
    // chat_mode. chat_mode is the creation-time topology classification and
    // stays 'group' even for user-converted topic chats; in our tenant we have
    // only ever seen chat_mode='topic' on a small set of legacy chats. Treating
    // chat_mode='topic' OR group_message_type='thread' as 'topic' covers both.
    const rawGmt = String(res.data?.group_message_type ?? '').toLowerCase();
    let mode: ChatMode;
    if (rawMode === 'p2p') mode = 'p2p';
    else if (rawMode === 'topic' || rawGmt === 'thread') mode = 'topic';
    else if (rawMode === 'group') mode = 'group';
    else {
      // Empty / unrecognized chat_mode (e.g. data={}, or a future enum value):
      // we genuinely can't confirm the type, so fail closed with 'unknown'
      // rather than guessing 'group' — honours this function's contract for
      // privacy-critical callers. (getChatMode still maps 'unknown'→'group' for
      // lenient routing, so non-strict consumers are unaffected.)
      logger.warn(`getChatModeStrict(${chatId}) unrecognized chat_mode='${rawMode}' — returning 'unknown'`);
      return { mode: 'unknown', failure: 'unrecognized' };
    }
    chatModeCache.set(`${larkAppId}::${chatId}`, { mode, cachedAt: Date.now(), strict: true });
    return { mode };
  } catch (err: any) {
    logger.warn(`getChatModeStrict(${chatId}) errored: ${err?.message ?? err}`);
    return {
      mode: 'unknown',
      failure: isTransientChatModeTransportError(err) ? 'transport' : 'unexpected',
    };
  }
}

/**
 * Public strict entry point: the classified mode from a direct chat.get, or
 * `'unknown'` when it can't be confirmed. Use for privacy-critical gates that
 * must fail closed (private `/card`). Never guesses `'group'`; always hits the
 * API and refreshes the shared cache on success.
 */
export async function getChatModeStrict(larkAppId: string, chatId: string): Promise<ChatMode | 'unknown'> {
  return (await resolveChatModeStrict(larkAppId, chatId)).mode;
}

export function getCachedChatMode(larkAppId: string, chatId: string): ChatMode | undefined {
  const cached = chatModeCache.get(`${larkAppId}::${chatId}`);
  if (cached && Date.now() - cached.cachedAt < CHAT_MODE_TTL_MS) return cached.mode;
  return undefined;
}

/** Like {@link getCachedChatMode}, but only returns modes proven by a successful
 *  strict chat.get. A lenient `unknown → group` fallback is never evidence that
 *  the chat is flat, so feature gates that must fail closed use this. */
export function getCachedChatModeStrict(larkAppId: string, chatId: string): ChatMode | undefined {
  const cached = chatModeCache.get(`${larkAppId}::${chatId}`);
  if (cached && cached.strict && Date.now() - cached.cachedAt < CHAT_MODE_TTL_MS) return cached.mode;
  return undefined;
}

/** The last topology this process learned for a chat, however old, and whether it is still within the TTL. */
export function getLastKnownChatMode(
  larkAppId: string,
  chatId: string,
): { mode: ChatMode; fresh: boolean } | undefined {
  const cached = chatModeCache.get(`${larkAppId}::${chatId}`);
  if (!cached) return undefined;
  return { mode: cached.mode, fresh: Date.now() - cached.cachedAt < CHAT_MODE_TTL_MS };
}

export interface ChatModeResolution {
  mode: ChatMode;
  /** True when the mode is an unconfirmed 'group' fallback (cold cache or non-transport failure). */
  fallback: boolean;
  /** True when a transient transport error reused a previously strict-confirmed mode. */
  stale?: boolean;
}

const REAL_GET_CHAT_MODE = Symbol.for('botmux.lark.realGetChatMode');
const REAL_GET_CHAT_MODE_WITH_FALLBACK = Symbol.for('botmux.lark.realGetChatModeWithFallback');

type ChatModeResolver = (larkAppId: string, chatId: string) => Promise<ChatModeResolveResult>;

async function resolveChatModeLenientWithMeta(
  larkAppId: string,
  chatId: string,
  options: { forceRefresh?: boolean },
  resolve: ChatModeResolver,
): Promise<ChatModeResolution> {
  const cacheKey = `${larkAppId}::${chatId}`;
  const cached = chatModeCache.get(cacheKey);
  if (!options.forceRefresh && cached && Date.now() - cached.cachedAt < CHAT_MODE_TTL_MS) {
    return { mode: cached.mode, fallback: false };
  }
  // Lenient default: an unconfirmed chat is treated as 'group' (a flat group is
  // the safer routing default than wrongly forcing threads). getChatModeStrict
  // already cached the result on success. A transport failure can reuse the last
  // successful strict topology even after its TTL; other unknowns keep the cold
  // default. Never cache the lenient fallback, so one failed lookup cannot poison
  // routing for the next five minutes.
  const resolved = await resolve(larkAppId, chatId);
  if (resolved.mode !== 'unknown') return { mode: resolved.mode, fallback: false };
  if (resolved.failure === 'transport') {
    const lastKnown = chatModeCache.get(cacheKey);
    if (lastKnown?.strict) {
      logger.warn(`getChatMode(${chatId}) transport failed; using last confirmed mode '${lastKnown.mode}'`);
      return { mode: lastKnown.mode, fallback: false, stale: true };
    }
  }
  const mode: ChatMode = 'group';
  logger.warn(`getChatMode(${chatId}) unconfirmed; falling back to 'group'`);
  return { mode, fallback: true };
}

/** Resolve the conversational topology of a chat (话题群 vs 普通群 vs p2p),
 *  returning provenance metadata (`fallback`, `stale`) alongside `mode` so
 *  callers like the event dispatcher can surface unconfirmed fallbacks in logs. */
export async function getChatModeWithFallback(
  larkAppId: string,
  chatId: string,
  options: { forceRefresh?: boolean } = {},
): Promise<ChatModeResolution> {
  return resolveChatModeLenientWithMeta(larkAppId, chatId, options, resolveChatModeStrict);
}
Object.defineProperty(getChatModeWithFallback, REAL_GET_CHAT_MODE_WITH_FALLBACK, { value: true });

/** Resolve the conversational topology of a chat (话题群 vs 普通群 vs p2p).
 *
 *  Cached per (appId, chatId) for 5 minutes. Any unconfirmed lookup falls back
 *  to 'group' so a flaky Lark API doesn't break message routing — chat-scope is
 *  the safer default than incorrectly forcing a thread, since users can always
 *  reply in-thread to escape it. That fallback is deliberately NOT cached, so
 *  the next message re-confirms. A transport failure may instead reuse the last
 *  previously confirmed strict topology, even past its TTL; other failure kinds
 *  (non-zero API code, unrecognized mode, unexpected error) keep the cold
 *  'group' default.
 *
 *  Calling this with a chat that's already known to be p2p (from
 *  message.chat_type === 'p2p') is fine but wasteful — prefer skipping the
 *  call in that case. */
export async function getChatMode(
  larkAppId: string,
  chatId: string,
  options: { forceRefresh?: boolean } = {},
): Promise<ChatMode> {
  return (await resolveChatModeLenientWithMeta(larkAppId, chatId, options, resolveChatModeStrict)).mode;
}
Object.defineProperty(getChatMode, REAL_GET_CHAT_MODE, { value: true });

/**
 * One durable event's process-local topology attempt. The raw result retains its
 * failure category so strict and lenient consumers can share the same chat.get
 * without weakening the strict gate or losing transport-only stale reuse.
 *
 * There is deliberately no forceRefresh method: conversion checks later in the
 * same event must still issue a fresh query. The registry releases this object
 * when the consumer attempt ends; a later event/retry acquires a fresh one.
 */
export interface ChatModeEventAttempt {
  readonly larkAppId: string;
  readonly chatId: string;
  resolveStrict(): Promise<ChatMode | 'unknown'>;
  resolveLenient(): Promise<ChatMode>;
  resolveLenientWithFallback?(): Promise<ChatModeResolution>;
}

export function createChatModeEventAttempt(larkAppId: string, chatId: string): ChatModeEventAttempt {
  let pending: Promise<ChatModeResolveResult> | undefined;
  const resolve = (): Promise<ChatModeResolveResult> => {
    // Unlike the global single-flight map, the event attempt keeps a settled
    // failure until the consumer ends. This is what covers the serial
    // warmer → ordering → routing sequence without creating a negative cache.
    pending ??= resolveChatModeStrict(larkAppId, chatId);
    return pending;
  };
  return {
    larkAppId,
    chatId,
    resolveStrict: async () => (await resolve()).mode,
    resolveLenient: async () => (await resolveChatModeLenientWithMeta(larkAppId, chatId, {}, resolve)).mode,
    resolveLenientWithFallback: () => resolveChatModeLenientWithMeta(larkAppId, chatId, {}, resolve),
  };
}

/**
 * Recall (delete) a message. Returns `true` only when Lark confirms success,
 * `false` on SDK throw or a non-zero response code — so callers that need to
 * know whether the withdraw actually happened (e.g. grant-card withdraw) can
 * fall back instead of assuming success. Recovery callers can accept an explicit
 * already-withdrawn response or supply a fallback when the recall window expires.
 */
export async function deleteMessage(
  larkAppId: string,
  messageId: string,
  options?: Pick<OutboundMessageOptions, 'beforeWrite'> & { acceptWithdrawn?: boolean; onRecallExpired?: () => Promise<void> },
): Promise<boolean> {
  assertLarkTransport(larkAppId, 'deleteMessage');
  const withdrawalConfirmed = (code: number | undefined) => code === LARK_CODE_MESSAGE_WITHDRAWN
    || code === LARK_CODE_MESSAGE_DELETED;
  // The return contract is governed by acceptWithdrawn; but the provider's
  // withdrawn/deleted code is itself proof the message is gone, so the cache
  // tombstone must be written even when the caller keeps receiving `false`.
  const outcomeFor = (code: number | undefined) => {
    if (code === LARK_CODE_MESSAGE_RECALL_EXPIRED) return 'expired';
    return withdrawalConfirmed(code) && !!options?.acceptWithdrawn;
  };
  // A provider-confirmed already-withdrawn/deleted outcome is still a recall for
  // cache warming: the local snapshot must be marked deleted even though the
  // delete call itself did not succeed with code 0. Recall-expired must not emit.
  const emitRecallTombstone = () => {
    deleteCardSnapshot(messageId);
    observeSessionHistoryLive({ kind: 'recall', larkAppId, messageId });
  };
  const outcome = await executeWithLarkGate(larkAppId, 'deleteMessage', async (gateCtx) => {
    const c = getBotClient(larkAppId);
    try {
      if (options?.beforeWrite) await options.beforeWrite();
      const res: any = await c.im.v1.message.delete({ path: { message_id: messageId } });
      if (res && typeof res.code === 'number' && res.code !== 0) {
        gateCtx.observeQuotaError(larkApiError('delete message', res), { op: 'deleteMessage' });
        logger.debug(`Delete message ${messageId} returned non-zero code: ${res.code} ${res.msg ?? ''}`);
        if (withdrawalConfirmed(res.code)) emitRecallTombstone();
        return outcomeFor(res.code);
      }
      emitRecallTombstone();
      return true;
    } catch (err) {
      gateCtx.observeQuotaError(err, { op: 'deleteMessage' });
      logger.debug(`Failed to delete message ${messageId}: ${err}`);
      const code = getLarkErrorCode(err);
      if (withdrawalConfirmed(code)) emitRecallTombstone();
      return outcomeFor(code);
    }
  });
  if (outcome !== 'expired') return outcome;
  if (!options?.onRecallExpired) return false;
  await options.onRecallExpired();
  return true;
}

export interface LarkPinRecord {
  messageId: string;
  chatId?: string;
  operatorId?: string;
  operatorIdType?: string;
  createTime?: string;
}

function normalizeLarkPinRecord(pin: any): LarkPinRecord {
  return {
    messageId: typeof pin?.message_id === 'string' ? pin.message_id : '',
    chatId: typeof pin?.chat_id === 'string' ? pin.chat_id : undefined,
    operatorId: typeof pin?.operator_id === 'string' ? pin.operator_id : undefined,
    operatorIdType: typeof pin?.operator_id_type === 'string' ? pin.operator_id_type : undefined,
    createTime: typeof pin?.create_time === 'string' ? pin.create_time : undefined,
  };
}

/**
 * Pin a message in a chat (best-effort QoL). Returns the exact Pin record only
 * when Lark explicitly confirms success (`code === 0`) and includes `data.pin`;
 * any other outcome returns `null` and must not affect session behavior.
 */
export async function pinMessage(larkAppId: string, messageId: string): Promise<LarkPinRecord | null> {
  assertLarkTransport(larkAppId, 'pinMessage');
  const c = getBotClient(larkAppId);
  try {
    await assertMessageWriteAllowed(larkAppId, messageId);
    const res: any = await c.im.v1.pin.create({ data: { message_id: messageId } });
    if (res?.code !== 0) {
      logger.debug(`[pin:${larkAppId}] failed message=${messageId} code=${res?.code ?? 'missing'}`);
      return null;
    }
    const rawPin = res.data?.pin;
    if (!rawPin || typeof rawPin !== 'object') {
      logger.debug(`[pin:${larkAppId}] failed message=${messageId} code=0 missing=data.pin`);
      return null;
    }
    return normalizeLarkPinRecord(rawPin);
  } catch (err) {
    logger.debug(`[pin:${larkAppId}] failed message=${messageId}: ${formatLarkError(err) ?? (err instanceof Error ? err.message : 'unknown error')}`);
    return null;
  }
}

const LARK_PIN_LIST_MAX_PAGE = 50;

/**
 * List every Pin record in one chat, following explicit page_token pagination.
 * This is a strict read wrapper: non-zero or missing `code`, missing next-page
 * tokens, and repeated tokens all throw so callers never silently accept a
 * truncated provenance chain.
 */
export async function listChatPins(larkAppId: string, chatId: string): Promise<LarkPinRecord[]> {
  const c = getBotClient(larkAppId);
  const out: LarkPinRecord[] = [];
  const seenPageTokens = new Set<string>();
  let pageToken: string | undefined;

  for (;;) {
    const res: any = await c.im.v1.pin.list({
      params: {
        chat_id: chatId,
        page_size: LARK_PIN_LIST_MAX_PAGE,
        ...(pageToken ? { page_token: pageToken } : {}),
      },
    });

    if (typeof res?.code !== 'number') {
      throw new Error('Failed to list chat pins: missing code');
    }
    if (res.code !== 0) {
      throw larkApiError('list chat pins', res, 'unknown error');
    }

    for (const item of res.data?.items ?? []) {
      out.push(normalizeLarkPinRecord(item));
    }

    if (res.data?.has_more !== true) break;
    const nextPageToken = res.data?.page_token;
    if (typeof nextPageToken !== 'string' || nextPageToken.length === 0 || nextPageToken.trim() !== nextPageToken) {
      throw new Error(`Failed to list chat pins for ${chatId}: malformed pagination token`);
    }
    if (seenPageTokens.has(nextPageToken)) {
      throw new Error(`Failed to list chat pins for ${chatId}: repeated page token ${nextPageToken}`);
    }
    seenPageTokens.add(nextPageToken);
    pageToken = nextPageToken;
  }

  return out;
}

/**
 * Unpin a message in a chat (best-effort QoL). Returns `true` only when Lark
 * explicitly confirms success (`code === 0`); any other outcome returns `false`
 * and must not affect session behavior.
 */
export async function unpinMessage(larkAppId: string, messageId: string): Promise<boolean> {
  assertLarkTransport(larkAppId, 'unpinMessage');
  const c = getBotClient(larkAppId);
  try {
    const res: any = await c.im.v1.pin.delete({ path: { message_id: messageId } });
    if (res?.code !== 0) {
      logger.debug(`[unpin:${larkAppId}] failed message=${messageId} code=${res?.code ?? 'missing'}`);
      return false;
    }
    return true;
  } catch (err) {
    logger.debug(`[unpin:${larkAppId}] failed message=${messageId}: ${formatLarkError(err) ?? (err instanceof Error ? err.message : 'unknown error')}`);
    return false;
  }
}

// LARK_CODE_EPHEMERAL_NOT_GROUP (18053, `chat can not be thread`): ephemeral
// cards only work in plain `group` chats — defined in lark-errors.ts.

/**
 * Send a "visible-to-one-user" ephemeral card (`ephemeral/v1/send`). The card is
 * only shown to `openId`, sends no notification, and — unlike normal messages —
 * **cannot be PATCH-updated** (legacy interface). Multiple recipients require one
 * call each. Only works in plain `group` chats; topic/thread/p2p chats reject
 * with {@link LARK_CODE_EPHEMERAL_NOT_GROUP}. Returns the ephemeral message_id.
 */
export async function sendEphemeralCard(
  larkAppId: string, chatId: string, openId: string, cardJson: string,
  options?: Pick<OutboundMessageOptions, 'beforeWrite'>,
): Promise<string> {
  assertLarkTransport(larkAppId, 'sendEphemeralCard');
  cardJson = prepareLocalAddressContent(cardJson, 'interactive', linkFieldContext(larkAppId));
  cardJson = withoutMessageSecrets(larkAppId, cardJson, 'interactive');
  cardJson = prepareLarkMentionContent(larkAppId, cardJson, 'interactive');
  return executeWithLarkGate(larkAppId, 'sendEphemeralCard', async () => {
    const c = getBotClient(larkAppId);
    let card: unknown;
    try {
      card = JSON.parse(stampBotmuxCallbackMarkers(cardJson));
    } catch (err) {
      throw new Error(`Invalid ephemeral card JSON: ${err}`);
    }
    if (options?.beforeWrite) await options.beforeWrite();
    const res: any = await (c as any).request({
      method: 'POST',
      url: '/open-apis/ephemeral/v1/send',
      data: { chat_id: chatId, open_id: openId, msg_type: 'interactive', card },
    });
    if (res.code !== 0) {
      throw larkApiError('send ephemeral card', res);
    }
    const messageId = res.data?.message_id;
    logger.info(`Sent ephemeral card ${messageId ?? '(no id)'} to ${openId} in chat ${chatId}`);
    return messageId ?? '';
  });
}

/**
 * Delete a previously-sent ephemeral card (`ephemeral/v1/delete`). Ephemeral
 * cards CANNOT be PATCH-updated (see {@link sendEphemeralCard}), so the picker's
 * "in-place refresh" (page / search / select) is implemented as delete-then-
 * resend; this is the delete half. Best-effort: returns false on any failure
 * (already gone, network) rather than throwing — a stale ephemeral card lingering
 * is a cosmetic issue, not a correctness one, and the caller has already sent the
 * replacement by the time cleanup runs.
 */
export async function deleteEphemeralCard(larkAppId: string, messageId: string, options?: { acceptWithdrawn?: boolean }): Promise<boolean> {
  assertLarkTransport(larkAppId, 'deleteEphemeralCard');
  return executeWithLarkGate(larkAppId, 'deleteEphemeralCard', async (gateCtx) => {
    const c = getBotClient(larkAppId);
    try {
      const res: any = await (c as any).request({
        method: 'POST',
        url: '/open-apis/ephemeral/v1/delete',
        data: { message_id: messageId },
      });
      if (res && typeof res.code === 'number' && res.code !== 0) {
        gateCtx.observeQuotaError(larkApiError('delete ephemeral card', res), { op: 'deleteEphemeralCard' });
        if (options?.acceptWithdrawn && res.code === LARK_CODE_EPHEMERAL_DELETED) return true;
        logger.debug(`Delete ephemeral card ${messageId} returned non-zero code: ${res.code} ${res.msg ?? ''}`);
        return false;
      }
      return true;
    } catch (err) {
      gateCtx.observeQuotaError(err, { op: 'deleteEphemeralCard' });
      if (options?.acceptWithdrawn && getLarkErrorCode(err) === LARK_CODE_EPHEMERAL_DELETED) return true;
      logger.debug(`Failed to delete ephemeral card ${messageId}: ${err}`);
      return false;
    }
  });
}

export interface MessageUpdateAcknowledgement { update_time?: string | number }
export type UpdateMessageOptions = Pick<OutboundMessageOptions, 'beforeWrite' | 'maxRateLimitRetries' | 'signal' | 'onPossibleCommit'>;
export function updateMessage(larkAppId: string, messageId: string, cardJson: string): Promise<void>;
export function updateMessage(larkAppId: string, messageId: string, cardJson: string, options: UpdateMessageOptions): Promise<void>;
export function updateMessage(larkAppId: string, messageId: string, cardJson: string, returnAcknowledgement: true): Promise<MessageUpdateAcknowledgement | undefined>;
export function updateMessage(larkAppId: string, messageId: string, cardJson: string, options: UpdateMessageOptions & { returnAcknowledgement: true }): Promise<MessageUpdateAcknowledgement | undefined>;
export async function updateMessage(
  larkAppId: string, messageId: string, cardJson: string,
  optionsOrAck: (UpdateMessageOptions & { returnAcknowledgement?: boolean }) | boolean = {},
): Promise<MessageUpdateAcknowledgement | void> {
  const beforeWrite = typeof optionsOrAck === 'object' ? optionsOrAck.beforeWrite : undefined;
  const maxRateLimitRetries = typeof optionsOrAck === 'object' ? optionsOrAck.maxRateLimitRetries : undefined;
  const signal = typeof optionsOrAck === 'object' ? optionsOrAck.signal : undefined;
  const onPossibleCommit = typeof optionsOrAck === 'object' ? optionsOrAck.onPossibleCommit : undefined;
  const returnAcknowledgement = optionsOrAck === true || (typeof optionsOrAck === 'object' && optionsOrAck.returnAcknowledgement === true);
  assertLarkTransport(larkAppId, 'updateMessage');
  const expectedClient = snapshotBotClient(larkAppId, 'client');
  cardJson = guardReplyFooterSessionName({ messageId }, cardJson, 'interactive');
  cardJson = prepareLocalAddressContent(cardJson, 'interactive', linkFieldContext(larkAppId));
  cardJson = withoutMessageSecrets(larkAppId, cardJson, 'interactive');
  cardJson = prepareLarkMentionContent(larkAppId, cardJson, 'interactive');
  return executeWithLarkGate(larkAppId, 'updateMessage', async (gateCtx) => {
    const topicLookup = createTopicMessageLookupCache(lookupWriteTopic);
    await assertMessageWriteAllowed(larkAppId, messageId, topicLookup.lookup);
    if (beforeWrite) await beforeWrite(topicLookup.lookup);
    if (signal?.aborted) {
      gateCtx.skipQuotaRecovery();
      throw new LarkOutboundCancelledError('aborted', 'Outbound card update aborted before dispatch', { cause: signal.reason });
    }
    try {
      assertBotClientCurrent(larkAppId, 'client', expectedClient, 'updateMessage');
    } catch (err) {
      gateCtx.skipQuotaRecovery();
      throw err;
    }
    const c = getBotClient(larkAppId);
    const stampedContent = stampBotmuxCallbackMarkers(cardJson);
    let res: any;
    try {
      res = await c.im.v1.message.patch({
        path: { message_id: messageId },
        data: { content: stampedContent },
      });
    } catch (err: any) {
      if (wireRejectionMayHaveCommitted(err)) onPossibleCommit?.();
      const code = getLarkErrorCode(err);
      if (code === LARK_CODE_MESSAGE_WITHDRAWN) {
        throw withdrawnWriteError(larkAppId, messageId);
      }
      if (code === LARK_CODE_MESSAGE_UPDATE_EXPIRED) {
        throw new MessageUpdateExpiredError(messageId);
      }
      throw err;
    }
    if (res.code !== 0) {
      const apiErr = larkApiError('update message', res);
      if (wireRejectionMayHaveCommitted(apiErr)) onPossibleCommit?.();
      if (res.code === LARK_CODE_MESSAGE_WITHDRAWN) throw withdrawnWriteError(larkAppId, messageId);
      if (res.code === LARK_CODE_MESSAGE_UPDATE_EXPIRED) throw new MessageUpdateExpiredError(messageId);
      throw apiErr;
    }
    onPossibleCommit?.();
    recordCardSnapshot(messageId, stampedContent, { larkAppId });
    if (returnAcknowledgement) return res.data;
  }, {
    ...(maxRateLimitRetries !== undefined ? { maxRateLimitRetries } : {}),
    ...(signal ? { signal } : {}),
  });
}

/** What every card going out as a click's result passes through, whichever way it travels. */
export function prepareClickedCard(larkAppId: string, card: Record<string, unknown>): Record<string, unknown> {
  let cardJson = JSON.stringify(card);
  cardJson = prepareLocalAddressContent(cardJson, 'interactive', linkFieldContext(larkAppId));
  cardJson = withoutMessageSecrets(larkAppId, cardJson, 'interactive');
  cardJson = prepareLarkMentionContent(larkAppId, cardJson, 'interactive');
  return JSON.parse(stampBotmuxCallbackMarkers(cardJson)) as Record<string, unknown>;
}

export async function updateInteractiveCardByToken(
  larkAppId: string,
  token: string,
  card: Record<string, unknown>,
  options?: { singleAttempt?: boolean },
): Promise<void> {
  assertLarkTransport(larkAppId, 'updateInteractiveCardByToken');
  const stampedCard = prepareClickedCard(larkAppId, card);
  // A callback token permits at most two delayed updates. The generic gate
  // default (three retries) can exhaust it; the post-lock caller marks its last
  // permitted request singleAttempt so nested retries cannot add a third use.
  return executeWithLarkGate(larkAppId, 'updateInteractiveCardByToken', async () => {
    const c = getBotClient(larkAppId);
    const res: any = await c.request({
      method: 'POST',
      url: '/open-apis/interactive/v1/card/update',
      data: { token, card: stampedCard },
    });
    if (res.code !== 0) throw larkApiError('update interactive card by token', res);
  }, { retryMaxAttempts: options?.singleAttempt ? 0 : 1 });
}

export interface CardStreamingSettings {
  /** Original message from the persisted stream lease; required by stop policy. */
  messageId?: string;
  streamingMode: boolean;
  sequence: number;
  uuid: string;
  summary?: string;
  /** Applied when opening a stream. Omitted when only finalizing it. */
  print?: {
    frequencyMs: number;
    step: number;
    strategy: 'fast';
  };
}

/** Convert a sent interactive message into its CardKit entity id. */
export async function resolveCardKitId(larkAppId: string, messageId: string): Promise<string> {
  assertLarkTransport(larkAppId, 'resolveCardKitId');
  return executeWithLarkGate(larkAppId, 'resolveCardKitId', async () => {
    await assertMessageWriteAllowed(larkAppId, messageId);
    const c = getBotClient(larkAppId);
    let res: any;
    try {
      res = await c.cardkit.v1.card.idConvert({ data: { message_id: messageId } });
    } catch (err: any) {
      if (getLarkErrorCode(err) === LARK_CODE_MESSAGE_WITHDRAWN) {
        throw withdrawnWriteError(larkAppId, messageId);
      }
      throw err;
    }
    if (res.code !== 0) {
      if (res.code === LARK_CODE_MESSAGE_WITHDRAWN) throw withdrawnWriteError(larkAppId, messageId);
      throw larkApiError('resolve CardKit id', res);
    }
    const cardId = res.data?.card_id;
    if (!cardId) throw new Error('CardKit id conversion returned no card_id');
    bindCardKitSnapshotId(cardId, messageId);
    return cardId;
  });
}

/** Sequenced whole-card updates prevent a delayed pre-restart frame overwriting a newer status. */
export async function updateCardJson(larkAppId: string, cardId: string, messageId: string, content: string,
  sequence: number, uuid: string, options?: OutboundMessageOptions): Promise<void> {
  assertLarkTransport(larkAppId, 'updateCardJson');
  content = prepareLocalAddressContent(content, 'interactive', linkFieldContext(larkAppId));
  content = withoutMessageSecrets(larkAppId, content, 'interactive');
  content = prepareLarkMentionContent(larkAppId, content, 'interactive');
  return executeWithLarkGate(larkAppId, 'updateCardJson', async () => {
    await assertMessageWriteAllowed(larkAppId, messageId);
    if (options?.beforeWrite) await options.beforeWrite();
    let response: any;
    try {
      response = await getBotClient(larkAppId).cardkit.v1.card.update({
        path: { card_id: cardId }, data: { card: { type: 'card_json', data: content }, sequence, uuid },
      });
    } catch (err) {
      // Same withdrawn signal resolveCardKitId maps for the CardKit API.
      if (getLarkErrorCode(err) === LARK_CODE_MESSAGE_WITHDRAWN) throw withdrawnWriteError(larkAppId, messageId);
      throw err;
    }
    if (response.code !== 0) {
      if (response.code === LARK_CODE_MESSAGE_WITHDRAWN) throw withdrawnWriteError(larkAppId, messageId);
      throw larkApiError('update CardKit card', response);
    }
    updateCardSnapshotByCardId(cardId, content, messageId);
  });
}

/** Enable/finalize native CardKit streaming without replacing the whole card. */
export async function updateCardStreamingSettings(
  larkAppId: string,
  cardId: string,
  settings: CardStreamingSettings,
): Promise<void> {
  assertLarkTransport(larkAppId, 'updateCardStreamingSettings');
  settings = withoutNodeSecrets(larkAppId, sanitizeLocalAddressNode(settings, linkFieldContext(larkAppId)));
  settings = prepareLarkMentionNode(larkAppId, settings);
  return executeWithLarkGate(larkAppId, 'updateCardStreamingSettings', async () => {
    await assertMessageWriteAllowed(larkAppId, settings.messageId);
    const c = getBotClient(larkAppId);
    const config: Record<string, unknown> = {
      streaming_mode: settings.streamingMode,
      ...(settings.summary !== undefined ? { summary: { content: settings.summary } } : {}),
      ...(settings.print ? {
        streaming_config: {
          print_frequency_ms: { default: settings.print.frequencyMs },
          print_step: { default: settings.print.step },
          print_strategy: settings.print.strategy,
        },
      } : {}),
    };
    const res: any = await c.cardkit.v1.card.settings({
      path: { card_id: cardId },
      data: {
        settings: JSON.stringify({ config }),
        sequence: settings.sequence,
        uuid: settings.uuid,
      },
    });
    if (res.code !== 0) {
      throw larkApiError('update CardKit streaming settings', res);
    }
  });
}

/** Replace one text element's full content using CardKit's typewriter API. */
export async function updateCardStreamElementContent(
  larkAppId: string,
  cardId: string,
  elementId: string,
  content: string,
  sequence: number,
  uuid: string,
  messageId?: string,
): Promise<void> {
  assertLarkTransport(larkAppId, 'updateCardStreamElementContent');
  content = withoutReplySecrets(larkAppId, content);
  content = prepareLarkMentionContent(larkAppId, content, 'text');
  return executeWithLarkGate(larkAppId, 'updateCardStreamElementContent', async () => {
    await assertMessageWriteAllowed(larkAppId, messageId);
    const c = getBotClient(larkAppId);
    const res: any = await c.cardkit.v1.cardElement.content({
      path: { card_id: cardId, element_id: elementId },
      data: { content, sequence, uuid },
    });
    if (res.code !== 0) {
      throw larkApiError('stream CardKit element content', res);
    }
    updateCardSnapshotElementContent(cardId, elementId, content, messageId);
  });
}

/** Patch properties on one existing CardKit element without replacing the card. */
export async function patchCardStreamElement(
  larkAppId: string,
  cardId: string,
  elementId: string,
  partialElement: Record<string, unknown>,
  sequence: number,
  uuid: string,
  messageId?: string,
): Promise<void> {
  assertLarkTransport(larkAppId, 'patchCardStreamElement');
  partialElement = withoutNodeSecrets(larkAppId, sanitizeLocalAddressNode(partialElement, linkFieldContext(larkAppId)));
  partialElement = prepareLarkMentionNode(larkAppId, partialElement);
  return executeWithLarkGate(larkAppId, 'patchCardStreamElement', async () => {
    await assertMessageWriteAllowed(larkAppId, messageId);
    const c = getBotClient(larkAppId);
    const res: any = await c.cardkit.v1.cardElement.patch({
      path: { card_id: cardId, element_id: elementId },
      data: { partial_element: JSON.stringify(partialElement), sequence, uuid },
    });
    if (res.code !== 0) {
      throw larkApiError('patch CardKit element', res);
    }
    patchCardSnapshotElement(cardId, elementId, partialElement, messageId);
  });
}

/** Element-level writes bypass the whole-card egress, so stamp their callback
 * buttons here the same way (the parser drops stamped buttons from flattened
 * text read by other bots). */
function stampedCardNode(node: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(stampBotmuxCallbackMarkers(JSON.stringify(node))) as Record<string, unknown>;
}

/** Insert elements into an existing CardKit card (element-level; the rest of
 * the card, including a normalized answer body, is left untouched). */
export async function insertCardElements(
  larkAppId: string,
  cardId: string,
  placement: { type: 'insert_before' | 'insert_after'; targetElementId: string } | { type: 'append' },
  elements: Record<string, unknown>[],
  sequence: number,
  uuid: string,
  messageId?: string,
): Promise<void> {
  assertLarkTransport(larkAppId, 'insertCardElements');
  elements = elements.map(element => stampedCardNode(prepareLarkMentionNode(larkAppId,
    withoutNodeSecrets(larkAppId, sanitizeLocalAddressNode(element, linkFieldContext(larkAppId))))));
  return executeWithLarkGate(larkAppId, 'insertCardElements', async () => {
    await assertMessageWriteAllowed(larkAppId, messageId);
    const res: any = await getBotClient(larkAppId).cardkit.v1.cardElement.create({
      path: { card_id: cardId },
      data: {
        type: placement.type,
        ...(placement.type === 'append' ? {} : { target_element_id: placement.targetElementId }),
        elements: JSON.stringify(elements),
        sequence,
        uuid,
      },
    });
    if (res.code !== 0) throw larkApiError('insert CardKit elements', res);
    insertCardSnapshotElements(cardId, placement, elements, messageId);
  });
}

/** Replace one existing CardKit element as a whole, keeping its element id. */
export async function replaceCardElement(
  larkAppId: string,
  cardId: string,
  elementId: string,
  element: Record<string, unknown>,
  sequence: number,
  uuid: string,
  messageId?: string,
): Promise<void> {
  assertLarkTransport(larkAppId, 'replaceCardElement');
  element = stampedCardNode(prepareLarkMentionNode(larkAppId,
    withoutNodeSecrets(larkAppId, sanitizeLocalAddressNode(element, linkFieldContext(larkAppId)))));
  return executeWithLarkGate(larkAppId, 'replaceCardElement', async () => {
    await assertMessageWriteAllowed(larkAppId, messageId);
    const res: any = await getBotClient(larkAppId).cardkit.v1.cardElement.update({
      path: { card_id: cardId, element_id: elementId },
      data: { element: JSON.stringify(element), sequence, uuid },
    });
    if (res.code !== 0) throw larkApiError('replace CardKit element', res);
    replaceCardSnapshotElement(cardId, elementId, element, messageId);
  });
}

/** Remove one element from an existing CardKit card. */
export async function deleteCardElement(
  larkAppId: string,
  cardId: string,
  elementId: string,
  sequence: number,
  uuid: string,
  messageId?: string,
): Promise<void> {
  assertLarkTransport(larkAppId, 'deleteCardElement');
  return executeWithLarkGate(larkAppId, 'deleteCardElement', async () => {
    await assertMessageWriteAllowed(larkAppId, messageId);
    const res: any = await getBotClient(larkAppId).cardkit.v1.cardElement.delete({
      path: { card_id: cardId, element_id: elementId },
      data: { sequence, uuid },
    });
    if (res.code !== 0) throw larkApiError('delete CardKit element', res);
    deleteCardSnapshotElement(cardId, elementId, messageId);
  });
}

export async function getMessageDetail(
  larkAppId: string,
  messageId: string,
  options: { userCardContent?: boolean; userIdType?: 'open_id' } & LarkRequestOptions = {},
): Promise<any> {
  const key = options.signal ? undefined : JSON.stringify([larkAppId, messageId, options.userCardContent ?? true, options.timeoutMs ?? null, options.userIdType ?? null]);
  return readMessageWithinContext(key, async () => {
    const c = getBotClient(larkAppId);
    // card_msg_content_type=user_card_content returns the original card JSON
    // (including v2 schema/body/elements) instead of Lark's simplified fallback
    // ("请升级至最新版本客户端，以查看内容"). We default to true for single-message
    // fetches, but merge_forward enumeration MUST pass false — Lark returns
    // HTTP 500 when the param is combined with a merge_forward message_id.
    // Without the param, sub-messages still come back in the "Format A"
    // simplified card shape which extractCardContent handles.
    const userCardContent = options.userCardContent ?? true;
    const res = await larkGet(c, `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, {
      ...(userCardContent ? { card_msg_content_type: 'user_card_content' } : {}),
      // Opt into server-side sender names (sender_name / sender_i18n_names, for
      // user AND bot senders); without it the server omits them. Matters here for
      // merge_forward sub-messages, whose senders appear nowhere else.
      with_sender_name: 'true',
      ...(options.userIdType ? { user_id_type: options.userIdType } : {}),
    }, options);
    if (res.code !== 0) {
      throw larkApiError('get message', res);
    }
    const protection = new ProtectedResultStore(config.session.dataDir);
    return {
      items: (res.data?.items ?? []).map((item: unknown) => protection.redactMessage(item)),
      ...(res.data?.has_more !== undefined ? { has_more: res.data.has_more } : {}),
      ...(res.data?.page_token !== undefined ? { page_token: res.data.page_token } : {}),
    };
  });

}

/** Parse the sender union_id from an IM message fetched with
 * `user_id_type=union_id`. Kept pure so malformed provider responses can be
 * tested without mocking the Lark SDK. */
export function messageSenderUnionIdFromDetail(detail: unknown, messageId: string): string | null {
  const items = (detail as { items?: Array<{
    message_id?: unknown;
    sender?: { sender_type?: unknown; id_type?: unknown; id?: unknown };
  }> } | null)?.items;
  if (!Array.isArray(items)) return null;
  // 合并转发可能同时返回子消息，只有请求的那条消息能证明发送者身份。
  const sender = items.find(item => item?.message_id === messageId)?.sender;
  const unionId = typeof sender?.id === 'string' ? sender.id.trim() : '';
  if (sender?.sender_type !== 'user'
    || sender.id_type !== 'union_id'
    || !/^on_[A-Za-z0-9_-]{4,128}$/.test(unionId)) return null;
  return unionId;
}

/**
 * Recover the tenant-stable sender identity for one exact inbound message.
 * Lark sometimes omits union_id from the event envelope while the message API
 * can still return the same sender directly in union-id form.
 */
export async function resolveMessageSenderUnionId(
  larkAppId: string,
  messageId: string,
): Promise<string | null> {
  if (!messageId.startsWith('om_')) return null;
  try {
    const c = getBotClient(larkAppId);
    const res = await larkGet(c, `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, {
      user_id_type: 'union_id',
      with_sender_name: 'false',
    }, { timeoutMs: 2_000 });
    if (res?.code !== 0) return null;
    return messageSenderUnionIdFromDetail(res.data, messageId);
  } catch (err) {
    logger.debug(
      `[union_id] message sender resolve failed for ${messageId.substring(0, 12)}: `
      + `${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

/** Resolve a message's chat without collapsing provider failures into absence.
 * Authorization gates must distinguish unavailable evidence from a mismatch. */
export async function lookupMessageChatId(
  larkAppId: string,
  messageId: string,
  options?: LarkRequestOptions,
): Promise<string | null> {
  const detail = await getMessageDetail(larkAppId, messageId, {
    userCardContent: false,
    ...options,
  });
  const candidates = [detail?.items?.[0]?.chat_id, detail?.chat_id, detail?.message?.chat_id];
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

export async function getMessageChatId(
  larkAppId: string,
  messageId: string,
  options?: LarkRequestOptions,
): Promise<string | null> {
  try {
    return await lookupMessageChatId(larkAppId, messageId, options);
  } catch (err) {
    if (options?.signal?.aborted) {
      throw options.signal.reason instanceof Error ? options.signal.reason : err;
    }
    logger.debug(`[message] failed to resolve chat_id for ${messageId.substring(0, 12)}: ${err instanceof Error ? err.message : err}`);
    return null;
  }
}

/** Resolve the `omt_...` topic id for an `om_...` topic-root message. Topic
 *  routing itself keeps using the root message id; this helper is only for
 *  client AppLinks. */
export async function getMessageThreadId(
  larkAppId: string,
  messageId: string,
  options?: LarkRequestOptions,
): Promise<string | null> {
  try {
    const detail = await getMessageDetail(larkAppId, messageId, {
      userCardContent: false,
      ...options,
    });
    const candidates = [
      detail?.items?.[0]?.thread_id,
      detail?.thread_id,
      detail?.message?.thread_id,
    ];
    for (const value of candidates) {
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return null;
  } catch (err) {
    if (options?.signal?.aborted) {
      throw options.signal.reason instanceof Error ? options.signal.reason : err;
    }
    logger.debug(`[message] failed to resolve thread_id for ${messageId.substring(0, 12)}: ${err instanceof Error ? err.message : err}`);
    return null;
  }
}

/**
 * Download an image/file attached to a message.
 *
 * App token first, user token only as a fallback — a bot that can already read
 * the resource needs nobody's personal credentials, so most downloads never
 * touch a user token at all.
 *
 * `senderOpenId` names whose token to use for that fallback. It is the person
 * who SENT the attachment, which is the naturally correct choice: they can see
 * what they just posted. Passing nobody keeps the pre-existing behavior (any
 * token authorized for this bot), which is what the paths without a per-turn
 * sender still rely on.
 */
export async function downloadMessageResource(larkAppId: string, messageId: string, fileKey: string, type: 'image' | 'file' | 'video', savePath: string, senderOpenId?: string, options?: { allowUserTokenFallback?: boolean; fallbackMessageIds?: readonly string[]; withinRoot?: string; realRootAnchor?: string; maxBytes?: number; signal?: AbortSignal; quiet?: boolean; classifyPermissionDenied?: boolean }): Promise<void> {
  // apiOnly hard-gate BEFORE the app→user token fallback. Without this, the
  // App Token attempt (getBotClient) throws LarkTransportDisabledError, gets
  // caught below as a "failed app download", and silently falls through to the
  // raw user-token fetch — bypassing the boundary. A core-only bot has no
  // Feishu resource to download; refuse up front.
  assertLarkTransport(larkAppId, 'downloadMessageResource');
  options?.signal?.throwIfAborted();
  const protection = new ProtectedResultStore(config.session.dataDir);
  if (protection.hasProtection()) {
    const chatId = await lookupMessageChatId(larkAppId, messageId, { signal: options?.signal });
    protection.assertResourceReadable(messageId, fileKey, chatId ?? undefined);
  }
  options?.signal?.throwIfAborted();
  // Feishu downloads video bodies through the file endpoint.
  const apiType = type === 'video' ? 'file' : type;
  const dir = dirname(savePath);
  // The attachment bucket is writable from inside the file sandbox, so the
  // directory, an ancestor (attachments/<appId>) or the file name may be a
  // planted symlink. Check containment BEFORE mkdir (mkdir -p would otherwise
  // create the message directory wherever a planted ancestor points), refuse a
  // symlinked directory, remember which directory was validated, and land the
  // bytes via rename only into that same directory (identity + containment are
  // re-checked right before the rename — the network wait is the attacker's window).
  // The root itself (<dataDir>/attachments) is host-owned and may not exist yet.
  // Substitute session roots additionally require every component below the
  // canonical data-dir anchor to be a REAL directory, never a symlink target.
  if (options?.realRootAnchor && !options.withinRoot) throw new Error('realRootAnchor requires withinRoot');
  let root: string | undefined;
  if (options?.realRootAnchor) root = prepareRealAttachmentRoot(options.withinRoot!, options.realRootAnchor);
  else {
    if (options?.withinRoot && !existsSync(options.withinRoot)) mkdirSync(options.withinRoot, { recursive: true });
    if (options?.withinRoot) root = realpathSync(options.withinRoot);
  }
  if (root) assertExistingAncestorWithinRoot(dir, root);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const dirInfo = lstatSync(dir);
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    throw new Error(`Refusing to download into a non-directory: ${dir}`);
  }
  if (root) assertWithinRoot(realpathSync(dir), root, dir);
  const guard: DownloadDirGuard = { dev: dirInfo.dev, ino: dirInfo.ino, ...(root ? { root } : {}) };

  // Resolve resource ownership with the same app identity before borrowing a
  // user's token. A forward's outer ID, owning leaf and enclosing forward can
  // differ; retry only the IDs supplied by its parsed message tree.
  const messageIds = [...new Set([messageId, ...(options?.fallbackMessageIds ?? [])])];
  let resourceMessageId = messageId;
  for (const [index, candidateId] of messageIds.entries()) {
    resourceMessageId = candidateId;
    try {
      await downloadWithAppToken(larkAppId, resourceMessageId, fileKey, apiType, savePath, guard, options?.maxBytes, options?.signal);
      if (!options?.quiet) logger.info(`Downloaded ${type} ${fileKey} → ${savePath}`);
      return;
    } catch (appErr: any) {
      // A caller-imposed local limit is not a provider permission failure. Never
      // retry it with another message id or borrow a historical user's token.
      options?.signal?.throwIfAborted();
      if (appErr instanceof ResourceTooLargeError) throw appErr;
      // Decode the SDK's one-shot error stream once for all classifications.
      const errorCode = await getResourceErrorCode(appErr);
      options?.signal?.throwIfAborted();
      // External-group (234009) and restricted/confidential-mode (234038)
      // refusals are deterministic platform policies: never retry merge-forward
      // child IDs and never borrow the sender's OAuth credentials.
      const refusalReason = classifyLarkResourceRefusalCode(errorCode);
      if (refusalReason) {
        throw new ResourceDownloadRefusedError(refusalReason, errorCode!, { cause: appErr });
      }
      // Proxy refusals are not upstream Lark responses. Rate limits and gone
      // messages cannot be resolved by asking the sender to authorize access.
      if (getHostedProxyError(appErr)
        || errorCode === LARK_CODE_FREQUENCY_LIMITED || errorCode === LARK_CODE_CHAT_RATE_LIMITED
        || errorCode === LARK_CODE_MESSAGE_WITHDRAWN || errorCode === LARK_CODE_MESSAGE_DELETED) {
        throw appErr;
      }
      if (errorCode === 234003) {
        if (index + 1 < messageIds.length) continue;
        // "File not in msg." is not evidence that a personal token is missing.
        throw appErr;
      }
      // 234037 is a transfer-size limit, not an identity/permission failure.
      // Retry with the SAME app token, including passive-history downloads.
      // A failed Range transfer must propagate, never turn into a /login prompt.
      if (errorCode === LARK_RESOURCE_SIZE_LIMIT_CODE) {
        const c = getBotClient(larkAppId);
        try {
          await downloadResourceWithRange((start, end) => (c as any).request({
            method: 'GET',
            url: `/open-apis/im/v1/messages/${encodeURIComponent(resourceMessageId)}/resources/${encodeURIComponent(fileKey)}`,
            params: { type: apiType },
            headers: { Range: `bytes=${start}-${end}` },
            responseType: 'stream',
            timeout: 30_000,
            signal: options?.signal,
          }), savePath, guard, { maxBytes: options?.maxBytes });
        } catch (rangeErr) {
          options?.signal?.throwIfAborted();
          const rangeErrorCode = await getResourceErrorCode(rangeErr);
          const rangeRefusalReason = classifyLarkResourceRefusalCode(rangeErrorCode);
          if (rangeRefusalReason) {
            throw new ResourceDownloadRefusedError(rangeRefusalReason, rangeErrorCode!, { cause: rangeErr });
          }
          throw rangeErr;
        }
        if (!options?.quiet) logger.info(`Downloaded ${type} ${fileKey} → ${savePath} (via App Token Range)`);
        return;
      }
      // Passive history and non-human senders are only entitled to the
      // observing app's visibility: never borrow a historical sender's OAuth
      // credentials. For a definitive provider permission denial (the same
      // 400/403 class that would otherwise trigger User Token fallback) throw a
      // classified error so callers can skip just this resource while keeping
      // siblings; transient/ownership failures (503, 234003, local write
      // errors) stay hard failures.
      if (options?.allowUserTokenFallback === false) {
        // Opt-in classification for callers that need to distinguish a
        // definitive provider permission denial from hard failures while
        // keeping the original error-object propagation contract for all
        // other app-only callers (passive history, internal tasks, etc.).
        if (options?.classifyPermissionDenied) {
          const deniedStatus = resourceHttpStatus(appErr);
          if (deniedStatus === 400 || deniedStatus === 403) {
            throw new ResourceAppTokenPermissionError(deniedStatus, errorCode, { cause: appErr });
          }
        }
        throw appErr;
      }
      // A missing status (e.g. timeout or local write failure) is not a refusal.
      const status = resourceHttpStatus(appErr);
      if (status !== 400 && status !== 403) throw appErr;
      logger.debug(`App Token download failed (status=${status}, code=${errorCode ?? 'unknown'}), trying User Token fallback...`);
      break;
    }
  }

  // Fallback: User Token from botmux OAuth (/login)
  const bot = getBot(larkAppId);
  const brand = normalizeBrand(bot.config.brand);
  // Use the SENDER's own token: they posted this attachment, so their
  // credentials are the right ones and the download is attributed to them.
  //
  // Not gated on the policy. Tokens are stored per person now, so the old
  // no-openId lookup finds nothing once someone re-authorizes — they would have
  // just run /login, be told it succeeded, and still get "no User Token". The
  // openId is only ever a lookup key here; with the policy off it simply picks
  // the same person's token it always meant to.
  const resolved = await resolveUserTokenWithScopes(
    bot.config.larkAppId, bot.config.larkAppSecret, brand, senderOpenId, undefined, bot.config.openApiBaseUrl,
  );
  const resourceLogin = `/login --scope ${RESOURCE_DOWNLOAD_OAUTH_SCOPES.join(' ')}`;
  if (!resolved) {
    throw new UserTokenMissingError(
      `App Token 无法下载此资源，且未找到可用的 User Token。` +
      `请在话题中发送 ${resourceLogin} 完成授权后重试。`
    );
  }
  // access token 与 scope 来自同一次 TokenStore 加载/刷新；不能用另一时刻重读
  // 磁盘得到的 scope 去解释这份 token 的下载失败。
  const { accessToken: userToken, scopes: granted } = resolved;

  try {
    await downloadWithUserToken(userToken, resourceMessageId, fileKey, apiType, savePath, brand, guard, options?.maxBytes, bot.config.openApiBaseUrl);
  } catch (err) {
    const userRefusalCode = structuredLarkCode(err);
    const userRefusalReason = classifyLarkResourceRefusalCode(userRefusalCode);
    if (userRefusalReason) {
      throw new ResourceDownloadRefusedError(userRefusalReason, userRefusalCode!, { cause: err });
    }
    // 只认飞书明确返回的「用户身份缺 scope」（99991679）：HTTP 400/403 还可能是资源
    // 撤回、跨租户或 file-not-in-msg，不能因为 token 没记 im:resource 就推人去授权。
    // 响应带 missing_scopes 时以它为准；没有该数组时才用同一份凭证的 scope 快照兜底。
    const status = (err as { status?: unknown })?.status;
    const missingScopes = (err as { missingScopes?: unknown })?.missingScopes;
    const resourceMissing = Array.isArray(missingScopes)
      ? RESOURCE_DOWNLOAD_OAUTH_SCOPES.every(scope => missingScopes.includes(scope))
      : !!granted && !RESOURCE_DOWNLOAD_OAUTH_SCOPES.every(scope => granted.includes(scope));
    if ((status === 400 || status === 403)
      && structuredLarkCode(err) === LARK_CODE_USER_SCOPE_MISSING && resourceMissing) {
      throw new UserTokenMissingError(
        `App Token 无法下载此资源，你的 User Token 也还没有授权下载图片/文件（${RESOURCE_DOWNLOAD_OAUTH_SCOPES.join(' ')}）。` +
        `请在话题中发送 ${resourceLogin} 完成授权后重试。`,
        { cause: err },
      );
    }
    throw err;
  }
  logger.info(`Downloaded ${type} ${fileKey} → ${savePath} (via User Token)`);
}

// Axios and SDK versions expose the HTTP status on different objects.
function resourceHttpStatus(error: any): number | undefined {
  return error?.response?.status ?? error?.response?.statusCode ?? error?.status ?? error?.statusCode;
}

async function downloadWithAppToken(larkAppId: string, messageId: string, fileKey: string, type: 'image' | 'file', savePath: string, guard?: DownloadDirGuard, maxBytes?: number, signal?: AbortSignal): Promise<void> {
  const c = getBotClient(larkAppId);
  // Route through client.request() (empty-GET-body guard) instead of the
  // generated messageResource.get, which sends `{}` as a GET body and trips
  // gateway 411s. responseType:'stream' makes the interceptor resolve to the
  // raw readable stream; writeResourceToDisk drains it chunk-by-chunk.
  const request = () => (c as any).request({
    method: 'GET',
    url: `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(fileKey)}`,
    params: { type },
    responseType: 'stream',
    signal,
  });
  // Retry the same app GET once on an Axios timeout, before consuming any bytes.
  let res;
  try {
    res = await request();
  } catch (err: any) {
    signal?.throwIfAborted();
    if (resourceHttpStatus(err) != null || (err?.code !== 'ECONNABORTED' && err?.code !== 'ETIMEDOUT')) throw err;
    logger.debug(`App Token ${type} download timed out (code=${err.code}), retrying once...`);
    res = await request();
  }
  await writeResourceToDisk(res, savePath, guard, maxBytes, signal);
}

function resourceDownloadHttpError(message: string, status: number, body: string): Error {
  let code: number | undefined;
  let missingScopes: string[] | undefined;
  try {
    const payload = JSON.parse(body) as { code?: unknown; missing_scopes?: unknown };
    if (typeof payload.code === 'number') code = payload.code;
    if (Array.isArray(payload.missing_scopes)) {
      missingScopes = payload.missing_scopes.filter((scope): scope is string => typeof scope === 'string');
    }
  } catch {
    // 非 JSON 错误页没有可分类的业务码；保留原始 HTTP 错误，不猜成缺授权。
  }
  return Object.assign(new Error(message), { status, code, missingScopes });
}

async function downloadWithUserToken(userToken: string, messageId: string, fileKey: string, type: 'image' | 'file', savePath: string, brand: Brand = 'feishu', guard?: DownloadDirGuard, maxBytes?: number, openApiBaseUrl?: string): Promise<void> {
  const url = `${larkHosts(brand, openApiBaseUrl).openApi}/open-apis/im/v1/messages/${messageId}/resources/${fileKey}?type=${type}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${userToken}` },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    if (await isResourceSizeLimitError({ response: { data: body } })) {
      await downloadResourceWithRange(async (start, end) => {
        const partial = await fetch(url, {
          headers: { Authorization: `Bearer ${userToken}`, Range: `bytes=${start}-${end}` },
          signal: AbortSignal.timeout(30_000),
        });
        if (!partial.ok || !partial.body) {
          if (partial.status === 401) {
            await partial.body?.cancel();
            throw new UserTokenMissingError(`User Token 已失效（HTTP 401）。请在话题中发送 /login --scope ${RESOURCE_DOWNLOAD_OAUTH_SCOPES.join(' ')} 重新授权后重试。`);
          }
          const errorBody = await partial.text().catch(() => '');
          throw resourceDownloadHttpError(`Resource Range download failed: HTTP ${partial.status}`, partial.status, errorBody);
        }
        const stream = Readable.fromWeb(partial.body as any) as ResourceStream;
        stream.statusCode = partial.status;
        stream.headers = { 'content-range': partial.headers.get('content-range') ?? undefined };
        return stream;
      }, savePath, guard, { maxBytes });
      return;
    }
    // 401 = token 本身失效。其它响应先保留原始资源错误；只有结构化 99991679
    // 且确实缺 im:resource 时，外层才改写为按需授权提示，撤回/跨租户等不触发登录。
    if (res.status === 401) {
      throw new UserTokenMissingError(`User Token 已失效（HTTP 401）。请在话题中发送 /login --scope ${RESOURCE_DOWNLOAD_OAUTH_SCOPES.join(' ')} 重新授权后重试。`);
    }
    throw resourceDownloadHttpError(`Resource download failed: HTTP ${res.status} ${body}`, res.status, body);
  }
  const announcedBytes = Number(res.headers?.get?.('content-length'));
  if (maxBytes !== undefined && Number.isSafeInteger(announcedBytes) && announcedBytes > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw new ResourceTooLargeError(maxBytes, announcedBytes);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  // The history proxy disables user-token fallback, but keep the generic byte
  // limit correct for other callers too. Content-Length prechecks avoid the
  // large allocation when the server declares it; this check handles omissions
  // and lies before any bytes are published to disk.
  if (maxBytes !== undefined && buf.length > maxBytes) {
    throw new ResourceTooLargeError(maxBytes, buf.length);
  }
  await writeViaRename(savePath, async (fd) => { await fdWriteAll(fd, buf); }, guard);
}

async function writeResourceToDisk(res: any, savePath: string, guard?: DownloadDirGuard, maxBytes?: number, signal?: AbortSignal): Promise<void> {
  await writeViaRename(savePath, async (fd) => {
    if (res instanceof Buffer) {
      signal?.throwIfAborted();
      if (maxBytes !== undefined && res.length > maxBytes) {
        throw new ResourceTooLargeError(maxBytes, res.length);
      }
      await fdWriteAll(fd, res);
      return;
    }
    // SDK download responses expose getReadableStream alongside their legacy
    // writeFile(path) helper. Never use the path helper here: it would reopen
    // the staging pathname after the directory check and reintroduce the race.
    const stream = res && typeof res.getReadableStream === 'function'
      ? res.getReadableStream()
      : res;
    if (!stream || (typeof stream.pipe !== 'function' && typeof stream[Symbol.asyncIterator] !== 'function')) {
      throw new Error('Resource download did not return a readable stream');
    }
    // Drain the stream onto the pinned descriptor with raw callback writes.
    // Do not hand `fd` to a WriteStream: pipeline() destroys it on error and
    // closes the descriptor despite autoClose:false, which would double-close
    // (and potentially close a recycled fd belonging to another operation).
    let legacySink: Writable | undefined;
    const cancel = () => {
      try { stream.destroy?.(); } catch { /* The caller's signal already records cancellation. */ }
      if (legacySink && !legacySink.destroyed) {
        const reason = signal?.reason;
        legacySink.destroy(reason instanceof Error
          ? reason
          : Object.assign(new Error('Resource download aborted'), { name: 'AbortError' }));
      }
    };
    signal?.addEventListener('abort', cancel, { once: true });
    let position = 0;
    try {
      signal?.throwIfAborted();
      if (typeof stream[Symbol.asyncIterator] === 'function') {
        for await (const chunk of stream) {
          signal?.throwIfAborted();
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array | string);
          if (maxBytes !== undefined && position + buffer.length > maxBytes) {
            throw new ResourceTooLargeError(maxBytes, position + buffer.length);
          }
          await fdWriteAll(fd, buffer, position);
          position += buffer.length;
        }
      } else {
        // Readable.wrap() needs a legacy stream's read() protocol; a pipe-only
        // EventEmitter has no such method and otherwise hangs forever. Consume
        // its pipe directly with a backpressured Writable over the SAME fd.
        // finished() leaves source cancellation to the guarded catch below:
        // pipeline() would destroy the source first and could mask write errors.
        let activeWrite: Promise<void> | undefined;
        const sink = new Writable({
          write(chunk: Buffer | Uint8Array | string, _encoding, callback) {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array | string);
            if (maxBytes !== undefined && position + buffer.length > maxBytes) {
              callback(new ResourceTooLargeError(maxBytes, position + buffer.length));
              return;
            }
            activeWrite = fdWriteAll(fd, buffer, position);
            activeWrite.then(() => {
              position += buffer.length;
              callback();
            }, callback);
          },
        });
        legacySink = sink;
        const onSourceError = (error: Error) => sink.destroy(error);
        const onPrematureClose = () => {
          if (sink.writableEnded || sink.destroyed) return;
          sink.destroy(Object.assign(new Error('Resource download stream closed before end'), {
            code: 'ERR_STREAM_PREMATURE_CLOSE',
          }));
        };
        stream.once('error', onSourceError);
        stream.once('close', onPrematureClose);
        stream.once('aborted', onPrematureClose);
        try {
          stream.pipe(sink);
          await finished(sink);
        } catch (error) {
          // finished() may reject as soon as the source fails, while fdWriteAll
          // still owns an in-flight partial write. Do not let writeViaRename
          // close/reuse that numeric fd until the write has actually settled.
          if (activeWrite) await activeWrite.catch(() => undefined);
          throw error;
        } finally {
          stream.removeListener('error', onSourceError);
          stream.removeListener('close', onPrematureClose);
          stream.removeListener('aborted', onPrematureClose);
          legacySink = undefined;
        }
      }
      signal?.throwIfAborted();
    } catch (error) {
      // Abrupt iteration or a legacy sink failure does not reliably cancel a
      // pipe-only SOURCE: its network stream may keep emitting and holding
      // listeners. Cancel it explicitly, mirroring pipeline()'s destroy-on-error.
      // No error arg: the download already rejects with the original reason, and
      // a sourced 'error' event without a listener could itself crash the process.
      // This is idempotent for modern streams, whose iterator return already
      // destroyed them.
      //
      // Teardown must run inside its own guard: a throwing destroy() (e.g. an
      // already-closed socket) would otherwise replace the real download error,
      // changing caller-side classification, the user-token fallback and the
      // user-visible diagnostic. The original error is always what propagates.
      try {
        if (typeof stream.destroy === 'function') stream.destroy();
      } catch {
        // Fixed text only: a thrown value can be any JS value, including a
        // null-prototype object whose String()/coercion itself throws. Touching
        // it here would re-introduce the exact masking this guard prevents. The
        // real download error below is the only one callers classify on.
        logger.debug('resource download: source destroy after failure was ignored');
      }
      throw error;
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  }, guard);
}

export type LarkUploadFileType = 'opus' | 'mp4' | 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream';
export type LarkFileUploadMessageType = 'file' | 'media' | 'audio';
export type UploadFileOptions = {
  duration?: number;
  sensitive?: boolean;
  /** Outbound Feishu/Lark `msg_type` that will carry the returned `file_key` (default: `'file'`). */
  msgType?: LarkFileUploadMessageType;
  /** Cancel before staging, during gate/retry waits, or after upload before returning the key. */
  signal?: AbortSignal;
  /** Revalidate caller liveness before staging, before every upload attempt, and after upload resolves. */
  beforeWrite?: () => void | Promise<void>;
};

// Document extensions accepted by `/im/v1/files` for `msg_type: 'file'`.
// `.mp4` and `.opus` are intentionally excluded here: uploading them with
// `file_type: 'mp4' | 'opus'` binds the key to `msg_type: 'media' | 'audio'`
// and Feishu rejects posting that key as `msg_type: 'file'` (HTTP 400 230055).
const FILE_MSG_EXT_TO_FILE_TYPE: Readonly<Record<string, Exclude<LarkUploadFileType, 'opus' | 'mp4' | 'stream'>>> = {
  '.pdf': 'pdf',
  '.doc': 'doc', '.docx': 'doc',
  '.xls': 'xls', '.xlsx': 'xls',
  '.ppt': 'ppt', '.pptx': 'ppt',
};

/**
 * Resolve the `/im/v1/files` `file_type` matching the outbound `msg_type`.
 *
 * - `'media'` (video preview) -> `'mp4'`
 * - `'audio'` (voice bubble)  -> `'opus'`
 * - `'file'` (default)        -> document type (`pdf`/`doc`/`xls`/`ppt`) or
 *                                `'stream'` (including `.mp4` and `.opus`)
 */
export function resolveLarkUploadFileType(
  fileName: string,
  targetMsgType: LarkFileUploadMessageType = 'file',
): LarkUploadFileType {
  if (targetMsgType === 'media') return 'mp4';
  if (targetMsgType === 'audio') return 'opus';
  const ext = extname(basename(fileName)).toLowerCase();
  return Object.hasOwn(FILE_MSG_EXT_TO_FILE_TYPE, ext) ? FILE_MSG_EXT_TO_FILE_TYPE[ext]! : 'stream';
}

export async function uploadImage(
  larkAppId: string,
  imagePath: string | Buffer,
  opts?: { sensitive?: boolean; signal?: AbortSignal; beforeWrite?: () => void | Promise<void> },
): Promise<string> {
  assertLarkTransport(larkAppId, 'uploadImage');
  const expectedUploadClient = snapshotBotClient(larkAppId, 'upload');
  const assertUploadActive = async (stage: string): Promise<void> => {
    if (opts?.signal?.aborted) {
      throw new LarkOutboundCancelledError('aborted', `Lark image upload aborted (${stage})`, { cause: opts.signal.reason });
    }
    assertBotClientCurrent(larkAppId, 'upload', expectedUploadClient, 'uploadImage');
    if (opts?.beforeWrite) await opts.beforeWrite();
    if (opts?.signal?.aborted) {
      throw new LarkOutboundCancelledError('aborted', `Lark image upload aborted (${stage})`, { cause: opts.signal.reason });
    }
    assertBotClientCurrent(larkAppId, 'upload', expectedUploadClient, 'uploadImage');
  };
  await assertUploadActive('before_upload');
  return executeWithLarkGate(larkAppId, 'uploadImage', async (gateCtx) => {
    try {
      await assertUploadActive('before_attempt');
    } catch (cancelErr) {
      gateCtx.skipQuotaRecovery();
      throw cancelErr;
    }
    const c = getBotUploadClient(larkAppId);
    const buf = Buffer.isBuffer(imagePath) ? imagePath : readFileSync(imagePath);
    // SDK returns { image_key } directly (not wrapped in { code, data })
    const res = await c.im.v1.image.create({
      data: { image_type: 'message', image: buf },
    });
    const imageKey = res?.image_key;
    if (!imageKey) throw new Error(opts?.sensitive
      ? 'Protected result image upload failed'
      : `Failed to upload image: no image_key in response (${JSON.stringify(res)})`);
    try {
      await assertUploadActive('after_upload');
    } catch (cancelErr) {
      gateCtx.skipQuotaRecovery();
      throw cancelErr;
    }
    if (!opts?.sensitive) logger.info(`Uploaded image ${Buffer.isBuffer(imagePath) ? '(buffer)' : imagePath} → ${imageKey}`);
    return imageKey;
  }, opts?.signal ? { signal: opts.signal } : undefined);
}

export async function uploadFile(larkAppId: string, source: string | { name: string; bytes: Buffer }, opts?: UploadFileOptions): Promise<string> {
  assertLarkTransport(larkAppId, 'uploadFile');
  const expectedUploadClient = snapshotBotClient(larkAppId, 'upload');
  const assertUploadActive = async (stage: string): Promise<void> => {
    if (opts?.signal?.aborted) {
      throw new LarkOutboundCancelledError('aborted', `Lark file upload aborted (${stage})`, { cause: opts.signal.reason });
    }
    assertBotClientCurrent(larkAppId, 'upload', expectedUploadClient, 'uploadFile');
    if (opts?.beforeWrite) await opts.beforeWrite();
    if (opts?.signal?.aborted) {
      throw new LarkOutboundCancelledError('aborted', `Lark file upload aborted (${stage})`, { cause: opts.signal.reason });
    }
    assertBotClientCurrent(larkAppId, 'upload', expectedUploadClient, 'uploadFile');
  };
  await assertUploadActive('before_staging');
  const fileName = basename(typeof source === 'string' ? source : source.name);
  const fileType = resolveLarkUploadFileType(fileName, opts?.msgType);
  // `duration` (ms) only applies to opus voice uploads — it sets the length
  // shown on the Feishu voice bubble. Lark wants ≥1000ms; clamp up.
  const duration = fileType === 'opus' && opts?.duration
    ? Math.max(1000, Math.round(opts.duration))
    : undefined;
  // The `file` part must be a file stream, not a Buffer. The SDK hands `data`
  // to axios, which appends a Buffer to form-data WITHOUT a filename; Feishu
  // then treats the part as a plain form field and rejects it with
  // 400 code=9499 once it passes ~25–26MiB (the documented file limit is
  // 30MiB). An fs.ReadStream carries `path`, so form-data emits `filename=`.
  // form-data also trusts stat(path).size for Content-Length, which is not
  // reliable for FIFOs or virtual files (both can report zero while yielding
  // bytes). Stage those sources and in-memory bytes ONCE before the gate: a
  // one-shot FIFO must never be reopened for a retry. Ordinary non-empty files
  // still stream directly, with a fresh stream for every attempt.
  let tmpDir: string | undefined;
  try {
    let filePath: string;
    if (typeof source === 'string') {
      const sourceStat = statSync(source);
      filePath = source;
      if (!sourceStat.isFile() || sourceStat.size === 0) {
        tmpDir = mkdtempSync(join(tmpdir(), 'botmux-upload-'));
        filePath = join(tmpDir, fileName);
        await pipeline(createReadStream(source), createWriteStream(filePath));
      }
    } else {
      tmpDir = mkdtempSync(join(tmpdir(), 'botmux-upload-'));
      filePath = join(tmpDir, fileName);
      writeFileSync(filePath, source.bytes);
    }
    return await executeWithLarkGate(larkAppId, 'uploadFile', async (gateCtx) => {
      try {
        await assertUploadActive('before_attempt');
      } catch (cancelErr) {
        gateCtx.skipQuotaRecovery();
        throw cancelErr;
      }
      const c = getBotUploadClient(larkAppId);
      const size = statSync(filePath).size;
      const file = createReadStream(filePath);
      let fileKey: string | undefined;
      try {
        // SDK returns { file_key } directly (not wrapped in { code, data })
        const res: { file_key?: string } | null | undefined = await c.im.v1.file.create({
          data: { file_type: fileType, file_name: fileName, file, ...(duration ? { duration } : {}) },
        });
        fileKey = res?.file_key;
        if (!fileKey) throw new Error(`Failed to upload file: no file_key in response (${JSON.stringify(res)})`);
      } catch (err) {
        if (opts?.sensitive) logger.warn('Protected result upload failed');
        else logger.warn(`Upload file ${fileName} failed (size=${size} bytes, file_type=${fileType}): ${formatLarkError(err) ?? (err instanceof Error ? err.message : String(err))}`);
        throw err;
      } finally {
        if (!file.closed) {
          // events.once(file, 'close') would reject on a teardown-time error,
          // replacing the SDK result/error and skipping the outer temp cleanup.
          // Only close settles this wait; the error listener prevents an
          // uncaught exception while destroy() completes the close lifecycle.
          await new Promise<void>((resolve) => {
            file.once('close', resolve);
            file.on('error', () => {});
            file.destroy();
          });
        }
      }
      try {
        await assertUploadActive('after_upload');
      } catch (cancelErr) {
        gateCtx.skipQuotaRecovery();
        throw cancelErr;
      }
      if (!opts?.sensitive) logger.info(`Uploaded file ${fileName} (${size} bytes) → ${fileKey}`);
      return fileKey;
    }, opts?.signal ? { signal: opts.signal } : undefined);
  } finally {
    if (tmpDir) {
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch (err) {
        // Cleanup is best-effort: never turn an uploaded file_key into a failure
        // or hide the original upload error behind a local rm failure.
        logger.warn(`Failed to remove upload temp dir ${tmpDir}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
}

/**
 * Resolve emails to Lark open_ids via batch user lookup.
 * Accepts mixed input: items starting with "ou_" are kept as-is; everything else
 * must be a full email address (e.g. "alice@example.com") and is looked up.
 * Returns an array of open_ids (unresolvable entries are dropped with a warning).
 */
/**
 * Resolve a raw allowedUsers list (mix of `ou_*` open_ids and emails) into
 * open_ids, AND return a `raw entry → resolved open_id` map. The map lets
 * `/revoke` delete the correct raw entry (email OR open_id) from bots.json so
 * the revocation survives a restart. open_id entries map to themselves;
 * resolved emails are keyed by the EXACT raw email string from the config
 * (matched case-insensitively against the API's returned email) so the map key
 * always equals what's in `allowedUsers`. Unresolvable emails are dropped.
 */
/**
 * Per-raw-entry outcome of an allowedUsers resolve:
 *  - `resolved`   — turned into an ou_ this pass (or a literal ou_ kept as-is).
 *  - `transient`  — contact API transiently failed (throw / rate limit / 5xx);
 *                   a last-known-good cache MAY be reused for this entry.
 *  - `definitive` — id invalid / not visible / not found (DEFINITIVE codes) or
 *                   a code-0 batch that simply didn't return this email; the
 *                   entry is genuinely gone and MUST NOT be revived from cache.
 */
export type EntryResolveStatus = 'resolved' | 'transient' | 'definitive';

export type TargetAppOpenIdResolution =
  | { status: 'resolved'; openId: string }
  | { status: 'transient' }
  | { status: 'definitive' };

function maskedIdentityForLog(value: string): string {
  if (value.length <= 12) return `${value.slice(0, 3)}...`;
  return `${value.slice(0, 6)}...${value.slice(-4)}`;
}

/**
 * Resolve a human union_id into the open_id issued by the target bot app.
 *
 * XPI choice cards must use this boundary instead of reusing the inbound
 * event's open_id: open_id is app-scoped, while a cross-app interruption may
 * have been observed through another app.  The caller receives only a stable
 * result class; logs deliberately keep both identities masked.
 */
export async function resolveTargetAppOpenId(
  larkAppId: string,
  unionId: string,
): Promise<TargetAppOpenIdResolution> {
  try {
    const c = getBotClient(larkAppId);
    const res = await larkGet(c, `/open-apis/contact/v3/users/${encodeURIComponent(unionId)}`, {
      user_id_type: 'union_id',
    });
    const openId = res?.data?.user?.open_id;
    if (res?.code === 0 && typeof openId === 'string' && openId.startsWith('ou_')) {
      logger.info(
        `[target-app-identity] resolved union=${maskedIdentityForLog(unionId)} `
        + `open=${maskedIdentityForLog(openId)} app=${larkAppId}`,
      );
      return { status: 'resolved', openId };
    }
    const definitive = res?.code === 0 || !!classifyContactErrorCode(res?.code);
    logger.warn(
      `[target-app-identity] ${definitive ? 'definitive' : 'transient'} miss `
      + `union=${maskedIdentityForLog(unionId)} app=${larkAppId} code=${String(res?.code ?? 'unknown')}`,
    );
    return { status: definitive ? 'definitive' : 'transient' };
  } catch (err) {
    const code = getLarkErrorCode(err);
    const definitive = !!classifyContactErrorCode(code);
    logger.warn(
      `[target-app-identity] ${definitive ? 'definitive' : 'transient'} error `
      + `union=${maskedIdentityForLog(unionId)} app=${larkAppId} code=${String(code ?? 'unknown')}`,
    );
    return { status: definitive ? 'definitive' : 'transient' };
  }
}

/** Resolve union_id to a configured application's open_id without requiring
 *  that bot to be registered in this daemon. Uses a detached client built
 *  from the configured app credentials / hosted transport. */
export async function resolveTargetAppOpenIdWithConfig(
  cfg: Pick<BotConfig, 'larkAppId' | 'larkAppSecret' | 'brand' | 'clientAssertion' | 'openApiBaseUrl' | 'larkTransport'>,
  unionId: string,
): Promise<TargetAppOpenIdResolution> {
  try {
    const c = createDetachedLarkClient(cfg);
    const res = await larkGet(c, `/open-apis/contact/v3/users/${encodeURIComponent(unionId)}`, {
      user_id_type: 'union_id',
    });
    const openId = res?.data?.user?.open_id;
    if (res?.code === 0 && typeof openId === 'string' && openId.startsWith('ou_')) {
      return { status: 'resolved', openId };
    }
    const definitive = res?.code === 0 || !!classifyContactErrorCode(res?.code);
    return { status: definitive ? 'definitive' : 'transient' };
  } catch (err) {
    const code = getLarkErrorCode(err);
    return { status: classifyContactErrorCode(code) ? 'definitive' : 'transient' };
  }
}

function isPermanentContactErrorCode(code: number | undefined): boolean {
  return (
    code === LARK_CODE_CONTACT_INVALID_PARAM ||
    code === LARK_CODE_CONTACT_NO_SUCH_USER ||
    code === LARK_CODE_CONTACT_NOT_VISIBLE ||
    code === LARK_CODE_APP_SCOPE_MISSING ||
    code === LARK_CODE_USER_SCOPE_MISSING ||
    code === LARK_CODE_CROSS_APP_OPEN_ID
  );
}

/**
 * Retry a contact API operation on transient failure (network timeout / 5xx / rate limit).
 * Definitive / permanent errors (invalid_id / not_visible / cross_app / missing scope) fail immediately without retry.
 */
async function retryContactTransient(
  op: () => Promise<any>,
  opts: { maxAttempts?: number; baseMs?: number; label?: string } = {},
): Promise<any> {
  const maxAttempts = opts.maxAttempts ?? 2;
  const baseMs = opts.baseMs ?? (process.env.NODE_ENV === 'test' ? 1 : 500);
  let attempt = 0;
  while (true) {
    attempt++;
    try {
      const res = await op();
      const code = (res as any)?.code;
      if (typeof code === 'number' && code !== 0) {
        const permanent = !!classifyContactErrorCode(code) || isPermanentContactErrorCode(code);
        if (!permanent && attempt < maxAttempts) {
          logger.warn(`[contact-resolve] ${opts.label ?? 'op'} transient code=${code}, retrying attempt ${attempt}/${maxAttempts}...`);
          await new Promise(r => setTimeout(r, baseMs * attempt));
          continue;
        }
      }
      return res;
    } catch (err: any) {
      const errCode = getLarkErrorCode(err);
      const permanent = !!classifyContactErrorCode(errCode) || isPermanentContactErrorCode(errCode);
      if (!permanent && attempt < maxAttempts) {
        logger.warn(`[contact-resolve] ${opts.label ?? 'op'} threw (${err?.message ?? err}), retrying attempt ${attempt}/${maxAttempts}...`);
        await new Promise(r => setTimeout(r, baseMs * attempt));
        continue;
      }
      throw err;
    }
  }
}

export async function resolveAllowedUsersWithMap(
  larkAppId: string, raw: string[],
): Promise<{
  resolved: string[];
  map: Map<string, string>;
  errored?: boolean;
  entryStatus: Map<string, EntryResolveStatus>;
  hasPermanentBatchError?: boolean;
  /**
   * Raw entries (email / mobile / on_) this pass PROVED unresolvable: a
   * code-0 batch omitted them, or a definitive contact code (41050 不可见 /
   * 41012 / 40001 / code-0 无 user) ruled them out. These are NOT transient —
   * no retry is scheduled and they must never be revived from cache. Literal
   * `ou_` is always kept as-is and never appears here. Callers surface them as
   * log warnings / user-facing hints instead of silently dropping them.
   */
  definitiveMisses: string[];
}> {
  const map = new Map<string, string>();
  // True when a TRANSIENT failure (throw / rate limit / server error) hit any
  // requested item — the caller can then say "resolution failed, retry" instead
  // of the misleading "this identifier does not exist". Definitive failures
  // (id invalid / not visible: DEFINITIVE_CONTACT_ERROR_CODES) don't set it.
  let errored = false;
  let hasPermanentBatchError = false;
  // Per-raw-entry outcome so callers can fall back to a last-known-good cache
  // ONLY for entries that transient-failed AND are still configured — never for
  // definitively-removed users (revives ex-owners) or entries no longer in
  // config (revives a swapped-out owner). See allowed-users-apply.ts. Any entry
  // not explicitly set below stays absent → treated as 'definitive' (drop).
  const entryStatus = new Map<string, EntryResolveStatus>();
  const openIds: string[] = [];
  const emails: string[] = [];
  const unionIds: string[] = [];
  // Mobile entries: keep the raw config string as the map key (exact-match with
  // allowedUsers), but remember the normalized (spaces/dashes stripped) form to
  // send to the API. batch_get_id accepts `mobiles` under the same
  // contact:user.id:readonly scope as emails. Lets phone-registered users with
  // no corporate email be an owner.
  const mobiles: string[] = [];
  const mobileRawByNorm = new Map<string, string>();
  for (const v of raw) {
    if (v.startsWith('ou_')) {
      map.set(v, v);
      // Literal ou_ is app-scoped and kept as-is (never dropped, mirrors
      // pre-existing behavior); the diagnostic GET below does not change this.
      entryStatus.set(v, 'resolved');
      openIds.push(v);
    } else if (v.startsWith('on_')) {
      // union_id (跨应用稳定)：运行时权限/私信/卡片全是 open_id 原生的，
      // 启动时用本 app 凭证把 on_ 翻成本 app 的 ou_，下游一律照旧用 open_id。
      unionIds.push(v);
    } else if (isMobileEntry(v)) {
      const norm = normalizeMobileEntry(v);
      mobiles.push(norm);
      mobileRawByNorm.set(norm, v);
    } else {
      emails.push(v);
    }
  }

  if (emails.length > 0 || unionIds.length > 0 || openIds.length > 0 || mobiles.length > 0) {
    const c = getBotClient(larkAppId);

    // Literal open_id is app-scoped. Keep it as-is for compatibility, but
    // diagnose the common misconfiguration where a different app's ou_ is copied
    // into this bot's allowedUsers and owner checks silently lock everyone out.
    for (const oid of openIds) {
      try {
        const res = await larkGet(c, `/open-apis/contact/v3/users/${encodeURIComponent(oid)}`, { user_id_type: 'open_id' });
        if (res?.code === LARK_CODE_CROSS_APP_OPEN_ID) {
          logger.warn(`allowedUsers open_id ${oid} belongs to another app for ${larkAppId}; use email or union_id (on_) instead.`);
        } else if (res?.code && res.code !== 0) {
          logger.debug(`verify allowedUsers open_id ${oid} non-zero code: ${res.code} ${res.msg ?? ''}`);
        }
      } catch (err: any) {
        logger.debug(`verify allowedUsers open_id ${oid} failed: ${err?.message ?? err}`);
      }
    }

    // union_id → 本 app open_id（单条查询；失败则丢弃该条，与 email 解析失败同口径）。
    for (const uid of unionIds) {
      try {
        const res = await retryContactTransient(
          () => larkGet(c, `/open-apis/contact/v3/users/${encodeURIComponent(uid)}`, { user_id_type: 'union_id' }),
          { label: `union_id ${uid}` },
        );
        const oid = res?.data?.user?.open_id as string | undefined;
        if (res.code === 0 && oid) {
          map.set(uid, oid);
          entryStatus.set(uid, 'resolved');
          logger.info(`Resolved ${uid} → ${oid}`);
        } else {
          // code-0 with no open_id is a DEFINITIVE miss (union user outside this
          // app's contact visibility → tenant returns an empty code-0 shell
          // rather than 41050), mirroring the email-batch not-in-list case above
          // and getUserProfileStrict's `code===0 ? 'not_visible'` rule. Bucketing
          // it 'transient' would (a) spin the never-converging retry/DM chain and
          // (b) revive a now-invisible owner from a stale cache. Only a non-zero
          // non-definitive code (network/5xx/rate-limit) is transient.
          const definitive = res?.code === 0 ? true : !!classifyContactErrorCode(res?.code);
          if (!definitive) errored = true;
          // Per-entry union GET: only APP-LEVEL capability failures (missing
          // scope) mark a permanent batch error — they fail every entry for
          // reasons unrelated to identity and must not be silenced. Per-entry
          // identity verdicts (41050 not-visible / 41012 / 40001 / 99992361)
          // are NOT batch-wide signals: mixed with a transient email batch they
          // would false-alarm on startup.
          if (res?.code === LARK_CODE_APP_SCOPE_MISSING || res?.code === LARK_CODE_USER_SCOPE_MISSING) hasPermanentBatchError = true;
          entryStatus.set(uid, definitive ? 'definitive' : 'transient');
          logger.warn(`Failed to resolve union_id ${uid} to open_id: ${res?.msg} (code: ${res?.code})`);
        }
      } catch (err: any) {
        const errCode = getLarkErrorCode(err);
        const definitive = !!classifyContactErrorCode(errCode);
        if (!definitive) errored = true;
        // Same as the non-throw branch above: only app-level missing-scope
        // codes are permanent batch signals; per-entry identity codes stay silent.
        if (errCode === LARK_CODE_APP_SCOPE_MISSING || errCode === LARK_CODE_USER_SCOPE_MISSING) hasPermanentBatchError = true;
        entryStatus.set(uid, definitive ? 'definitive' : 'transient');
        logger.warn(`resolve union_id ${uid} failed: ${err?.message ?? err}`);
      }
    }

    if (emails.length > 0) {
      try {
        const res = await retryContactTransient(
          () => (c as any).contact.v3.user.batchGetId({
            params: { user_id_type: 'open_id' },
            data: { emails, include_resigned: false },
          }),
          { label: `emails batch (${emails.length})` },
        );
        if (res.code !== 0) {
          // A non-zero batchGetId code is a WHOLE-REQUEST failure, not a
          // per-email identity verdict — even a permanent 4xx like 40001
          // (invalid argument) tells us nothing about whether any individual
          // owner still exists. Treating it as per-email definitive would
          // silently prune an email-only owner's last-known-good cache and
          // fail-closed lock them out. So mark every requested email TRANSIENT
          // (retry-eligible, cache-fallback-eligible). Only a code-0 response
          // that omits a specific email (below) is a per-entry definitive miss.
          errored = true;
          if (isPermanentContactErrorCode(res.code)) {
            hasPermanentBatchError = true;
          }
          for (const rawEmail of emails) entryStatus.set(rawEmail, 'transient');
          logger.warn(`Failed to resolve emails to open_ids: ${res.msg} (code: ${res.code})`);
        } else {
          const userList: any[] = res.data?.user_list ?? [];
          // 先按 normalized(email) → user_id 建查找表，再对原始请求的 raw email 逐个回填 map，
          // 保证 map 的 key 与 allowedUsers 里的字面值完全一致（防 API 大小写/规范化错配）。
          const byNorm = new Map<string, string>();
          for (const item of userList) {
            if (item.user_id && item.email) byNorm.set(String(item.email).toLowerCase(), item.user_id);
            else if (!item.user_id) logger.warn(`Could not resolve email: ${item.email}`);
          }
          for (const rawEmail of emails) {
            const uid = byNorm.get(rawEmail.toLowerCase());
            if (uid) {
              map.set(rawEmail, uid);
              entryStatus.set(rawEmail, 'resolved');
              logger.info(`Resolved ${rawEmail} → ${uid}`);
            } else {
              // Batch call itself succeeded (code 0) but this email is not in
              // the returned user_list → definitive miss (no such user / not
              // visible), NOT a transient failure. Do not fall back to cache.
              entryStatus.set(rawEmail, 'definitive');
              // 此前确定性 miss 完全静默（连 WARN 都没有），条目从运行时名单
              // 消失却无任何线索。只打日志：不拒绝写入、不发 owner DM。
              logger.warn(`allowedUsers email ${rawEmail} definitively unresolved for ${larkAppId} `
                + `(code-0 batch omitted it: no such user / not visible); entry dropped from the runtime allowlist.`);
            }
          }
        }
      } catch (err: any) {
        // A throw is a whole-request failure (network / timeout / 5xx / even a
        // thrown 4xx) — same reasoning as the non-zero-code branch above: it is
        // NOT a per-email identity verdict, so every requested email is
        // transient (retry + cache-fallback eligible), never definitive.
        errored = true;
        const errCode = getLarkErrorCode(err);
        if (isPermanentContactErrorCode(errCode)) {
          hasPermanentBatchError = true;
        }
        for (const rawEmail of emails) entryStatus.set(rawEmail, 'transient');
        logger.warn(`resolveAllowedUsers failed: ${err.message}`);
      }
    }

    if (mobiles.length > 0) {
      // Mirror the email branch exactly (same transient/definitive contract),
      // but over the `mobiles` field. Map keys are the RAW config entries (via
      // mobileRawByNorm) so exact-match with allowedUsers holds even though the
      // API is queried with the normalized number.
      try {
        const res = await retryContactTransient(
          () => (c as any).contact.v3.user.batchGetId({
            params: { user_id_type: 'open_id' },
            data: { mobiles, include_resigned: false },
          }),
          { label: `mobiles batch (${mobiles.length})` },
        );
        if (res.code !== 0) {
          // Whole-request failure — not a per-mobile verdict. Mark every
          // requested mobile TRANSIENT so a real owner isn't fail-closed out.
          errored = true;
          if (isPermanentContactErrorCode(res.code)) {
            hasPermanentBatchError = true;
          }
          for (const norm of mobiles) {
            const rawEntry = mobileRawByNorm.get(norm) ?? norm;
            entryStatus.set(rawEntry, 'transient');
          }
          logger.warn(`Failed to resolve mobiles to open_ids: ${res.msg} (code: ${res.code})`);
        } else {
          const userList: any[] = res.data?.user_list ?? [];
          // Index the API echo by a SINGLE canonical E.164 key. The API may echo
          // a mobile with or without the leading `+`, and Feishu does NOT promise
          // a byte-identical echo — canonicalMobileKey folds each number to one
          // stable key (trusting `+` as the country code; only a genuinely-bare
          // CN 11-digit number gets an 86 prefix). A single key per number, NOT a
          // key SET: a set that stripped `+` and then treated every leading-1
          // number as CN would collide a US `+1 3XX…` with a CN bare `13X…` and
          // bind the owner to the wrong person / evict a co-owner on overwrite.
          const byKey = new Map<string, string>();
          for (const item of userList) {
            if (item.user_id && item.mobile) {
              byKey.set(canonicalMobileKey(normalizeMobileEntry(String(item.mobile))), item.user_id);
            } else if (!item.user_id) {
              logger.warn(`Could not resolve mobile: ${item.mobile}`);
            }
          }
          for (const norm of mobiles) {
            const rawEntry = mobileRawByNorm.get(norm) ?? norm;
            // Match the requested number by its canonical key. Covers CN bare-11
            // ↔ +86 in both directions. If Feishu echoed an overseas number with
            // the `+` dropped it becomes a safe MISS (definitive → owner falls
            // back to email/union_id), never a cross-number mis-bind.
            const uid = byKey.get(canonicalMobileKey(norm));
            if (uid) {
              map.set(rawEntry, uid);
              entryStatus.set(rawEntry, 'resolved');
              logger.info(`Resolved ${rawEntry} → ${uid}`);
            } else {
              // code-0 but this mobile absent from user_list → definitive miss
              // (no such user / not visible), same as the email case.
              entryStatus.set(rawEntry, 'definitive');
              // 与 email 分支同口径：确定性 miss 只打日志，不再静默丢弃。
              logger.warn(`allowedUsers mobile ${rawEntry} definitively unresolved for ${larkAppId} `
                + `(code-0 batch omitted it: no such user / not visible); entry dropped from the runtime allowlist.`);
            }
          }
        }
      } catch (err: any) {
        errored = true;
        const errCode = getLarkErrorCode(err);
        if (isPermanentContactErrorCode(errCode)) {
          hasPermanentBatchError = true;
        }
        for (const norm of mobiles) {
          const rawEntry = mobileRawByNorm.get(norm) ?? norm;
          entryStatus.set(rawEntry, 'transient');
        }
        logger.warn(`resolveAllowedUsers (mobiles) failed: ${err.message}`);
      }
    }
  }

  // 解析不改变顺序：按 allowedUsers 的「原始配置顺序」回填 open_id，使
  // 「owner = 第一个 ou_」忠实反映配置里的排位（union/邮箱条目不再被甩到 ou_ 之后）。
  // 不可解析的条目丢弃；同一 open_id 去重并保留首次出现位置（同一人可能同时以
  // union/邮箱和字面 ou_ 两种形式登记）。
  const seen = new Set<string>();
  const resolved: string[] = [];
  for (const v of raw) {
    const oid = map.get(v);
    if (oid && !seen.has(oid)) {
      seen.add(oid);
      resolved.push(oid);
    }
  }
  // 一次性汇总本次确定性解析失败的原始条目（保持配置顺序），供调用方打日志 /
  // 在 /botconfig 回复里提示。所有标 definitive 的位置（email 批量、mobile
  // 批量、union_id 单查）都由这一张表覆盖；literal ou_ 恒为 resolved 不会出现，
  // transient 条目排除在外（重试仍可能恢复）。
  const definitiveMisses: string[] = [];
  for (const v of raw) {
    if (entryStatus.get(v) === 'definitive') definitiveMisses.push(v);
  }
  return { resolved, map, errored, entryStatus, hasPermanentBatchError, definitiveMisses };
}

/**
 * Best-effort resolve a user's open_id → canonical union_id (+ display name)
 * for pairing-login. Requires `contact:user.base:readonly` scope; on failure
 * (no scope / API error) returns {} so callers degrade to open_id-only identity.
 */
export async function resolveUserUnionId(larkAppId: string, openId: string): Promise<{ unionId?: string; name?: string }> {
  if (!openId) return {};
  try {
    const c = getBotClient(larkAppId);
    const res = await larkGet(c, `/open-apis/contact/v3/users/${encodeURIComponent(openId)}`, { user_id_type: 'open_id' });
    if (res.code === 0 && res.data?.user) {
      return { unionId: res.data.user.union_id ?? undefined, name: res.data.user.name ?? undefined };
    }
    if (res.code === LARK_CODE_CROSS_APP_OPEN_ID) {
      logger.warn(`resolveUserUnionId [${larkAppId}]: open_id ${openId} 属于其他应用（cross app）。` +
        `请在 allowedUsers 中改用邮箱或 union_id（on_ 前缀）代替 open_id。`);
    } else {
      logger.debug(`resolveUserUnionId non-zero code: ${res.code} ${res.msg}`);
    }
  } catch (err: any) {
    logger.debug(`resolveUserUnionId failed: ${err?.message ?? err}`);
  }
  return {};
}

export async function resolveAllowedUsers(larkAppId: string, raw: string[]): Promise<string[]> {
  return (await resolveAllowedUsersWithMap(larkAppId, raw)).resolved;
}

/** List a 话题 by its thread id (`omt_…`) directly, skipping the message.get
 *  round-trip `listThreadMessages` needs to resolve one from a root message.
 *
 *  The /quote picker already has the thread id: `im/v1/messages` returns
 *  `thread_id` on every 话题 message, so grouping the chat tail by that field
 *  yields the id for free. Going back through `listThreadMessages` would spend
 *  an extra API call re-deriving what we already know — and would fail for a
 *  话题 whose root message has been withdrawn (message.get 404s, and the
 *  by-root_id fallback scan can't see the 话题 either, since its replies carry
 *  `thread_id` but no `root_id` pointing at the missing root). */
export async function listMessagesByThreadId(
  larkAppId: string,
  threadId: string,
  pageSize: number = 50,
  options?: LarkRequestOptions & RecoverableMessageListOptions & { expectedChatId?: string },
): Promise<any[]> {
  return listByThread(getBotClient(larkAppId), threadId, pageSize, options);
}

/** Read the very first native reply to a daemon-created task seed. A later
 * matching reply or a chat scan cannot prove who originated a legacy task. */
export async function firstDispatchReply(appId: string, chatId: string, rootId: string, targetAppId: string): Promise<string | undefined> {
  const item = (await getMessageDetail(appId, rootId, { userCardContent: false, timeoutMs: 5000 }))?.items?.[0];
  if (item?.message_id !== rootId || item?.chat_id !== chatId || item?.sender?.id !== appId
      || !['app', 'bot'].includes(item.sender.sender_type) || !/^omt_[a-zA-Z0-9_-]+$/.test(item.thread_id ?? '')) return;
  const page = await larkGet(getBotClient(appId), '/open-apis/im/v1/messages', {
    container_id_type: 'thread', container_id: item.thread_id, sort_type: 'ByCreateTimeAsc', page_size: 3,
  }, { timeoutMs: 5000 });
  if (page.code !== 0) throw larkApiError('get first dispatch reply', page);
  const replies = page.data?.items?.filter((message: { message_id?: string }) => message.message_id !== rootId) ?? [];
  const nativeReply = (message: any) => message?.root_id === rootId && message.chat_id === chatId
    && message.thread_id === item.thread_id && !message.deleted
    && message.sender?.id === appId && ['app', 'bot'].includes(message.sender.sender_type);
  const first = replies[0];
  if (!nativeReply(first)) return;
  if (first.msg_type !== 'text') return first.message_id;
  // A legacy --repo task has exactly one unsigned initialization reply before
  // its signed kickoff. Verify that narrow shape and target; never search later
  // replies for a grant that could belong to a different sender's follow-up.
  const mentions = first.mentions;
  if (!Array.isArray(mentions) || mentions.length !== 1 || mentions[0].id_type !== 'open_id'
    || typeof mentions[0].id !== 'string' || typeof mentions[0].key !== 'string') return first.message_id;
  let text: unknown;
  try { text = JSON.parse(first.body?.content ?? '').text; } catch { return; }
  const key = mentions[0].key;
  if (typeof text !== 'string' || !text.startsWith(key)
    || !/^[ \t]+\/repo[ \t]+\S[^\r\n]*$/.test(text.slice(key.length))) return first.message_id;
  const targets = await resolveCurrentChatBotOpenIdsByLarkAppIds(appId, chatId, [targetAppId]);
  if (!targets.ok || targets.mappings.length !== 1 || targets.mappings[0]?.subjectOpenId !== mentions[0].id) return;
  const kickoff = replies[1];
  if (nativeReply(kickoff) && kickoff.msg_type === 'post') return kickoff.message_id;
}

/** The original app reads its exact card; unavailable reads never prove deletion. */
export async function dispatchConsentCardAvailable(appId: string, chatId: string, messageId: string): Promise<boolean> {
  let item: any;
  try {
    item = (await getMessageDetail(appId, messageId, { userCardContent: false, timeoutMs: 5000 }))?.items?.[0];
  } catch (error) {
    const code = getLarkErrorCode(error);
    // Both codes are terminal provider states: the message can never become
    // readable again, so the consent flow must rotate rather than throw forever.
    if (code === LARK_CODE_MESSAGE_WITHDRAWN || code === LARK_CODE_MESSAGE_DELETED) return false;
    throw error;
  }
  return item?.message_id === messageId && item.chat_id === chatId && !item.deleted
    && item.msg_type === 'interactive' && item.sender?.id === appId
    && ['app', 'bot'].includes(item.sender.sender_type);
}

export async function listThreadMessages(
  larkAppId: string,
  chatId: string,
  rootMessageId: string,
  pageSize: number = 50,
  options?: LarkRequestOptions & RecoverableMessageListOptions,
): Promise<any[]> {
  return (await listThreadMessagesWithContext(larkAppId, chatId, rootMessageId, pageSize, options)).messages;
}

/** Preserve whether membership was proved by a native thread container. A
 * root-only chat scan also matches ordinary quoted replies, so is not proof. */
export async function listThreadMessagesWithContext(
  larkAppId: string,
  chatId: string,
  rootMessageId: string,
  pageSize: number = 50,
  options?: LarkRequestOptions & RecoverableMessageListOptions,
): Promise<{
  messages: any[];
  threadId?: string;
  verifiedThread: boolean;
}> {
  const c = getBotClient(larkAppId);

  // Resolve the thread_id (omt_xxx) from a known thread reply.
  // container_id_type="thread" is faster and more reliable than scanning the whole chat.
  const threadId = await resolveThreadId(c, rootMessageId, chatId, options);

  if (threadId) {
    return {
      messages: await listByThread(c, threadId, pageSize, { ...options, expectedChatId: chatId }),
      threadId,
      verifiedThread: true,
    };
  }
  // Fallback: scan chat messages and filter by root_id
  return { messages: await listByChatFilter(c, chatId, rootMessageId, pageSize, options), verifiedThread: false };
}

/** Get the thread_id (omt_xxx) from the root message via message.get. */
async function resolveThreadId(
  c: any,
  rootMessageId: string,
  expectedChatId?: string,
  options?: LarkRequestOptions & RecoverableMessageListOptions,
): Promise<string | undefined> {
  options?.signal?.throwIfAborted();
  const rootTimeout = options?.rootResolveTimeoutMs ?? options?.timeoutMs;
  const fetchRoot = async (signal?: AbortSignal): Promise<string | undefined> => {
    const res = await larkGet(
      c,
      `/open-apis/im/v1/messages/${encodeURIComponent(rootMessageId)}`,
      {},
      { ...(rootTimeout ? { timeoutMs: rootTimeout } : {}), ...(signal ? { signal } : {}) },
    );
    options?.signal?.throwIfAborted();
    if (res.code === 0) {
      const item = res.data?.items?.[0];
      if (expectedChatId && typeof item?.chat_id === 'string' && item.chat_id && item.chat_id !== expectedChatId) {
        throw new Error(`Thread root message ${rootMessageId} belongs to a different chat`);
      }
      return item?.thread_id;
    }
    return undefined;
  };
  try {
    return rootTimeout || options?.signal
      ? await runBoundedOptionalRead(fetchRoot, rootTimeout, 'resolve topic thread_id', options?.signal)
      : await fetchRoot();
  } catch (err) {
    if (isAbortCancellationError(err, options?.signal)) throw err;
    if (err instanceof Error && err.message.includes('belongs to a different chat')) throw err;
    // Ignore — fallback to chat scan
  }
  return undefined;
}

/** Lark message.list rejects page_size > 50 with field_violations (max 50).
 *  Callers can still ask for more via pageSize — we just paginate harder. */
const LARK_MESSAGE_LIST_MAX_PAGE = 50;

function wantsUnlimitedMessages(pageSize: number): boolean {
  return pageSize <= 0 || !Number.isFinite(pageSize);
}

/** Per-request page_size for a caller-facing limit: unlimited (<=0 / non-finite)
 *  pages at the API max; otherwise never more than the API max. */
function messageListRequestPageSize(limit: number): number {
  return wantsUnlimitedMessages(limit) ? LARK_MESSAGE_LIST_MAX_PAGE : Math.min(limit, LARK_MESSAGE_LIST_MAX_PAGE);
}

interface MessagePageScan {
  requireCompletePages?: boolean;
  containerType: 'thread' | 'chat';
  containerId: string;
  /** Optional chat boundary check: rows carrying a different explicit `chat_id` fail closed. */
  expectedChatId?: string;
  /** page_size sent on every request (already within the API max of 50). */
  pageSize: number;
  /** `Failed to <errorAction>: …` text of the thrown {@link LarkApiError}. Differs
   *  per public entry point and is kept verbatim for log/regex compatibility. */
  errorAction: string;
  /** Per-request HTTP timeout, forwarded to every page request; unset keeps the SDK default. */
  timeoutMs?: number;
  /** Cancellation signal: forwarded to every page request and checked before the
   *  next page is fetched, so an aborted scan stops paging immediately. */
  signal?: AbortSignal;
  /** Chat containers only: Lark `start_time` / `end_time` (seconds) bounds. */
  startTimeMs?: number;
  endTimeMs?: number;
  /** Awaited before every page request (e.g. a caller-side request pacer). */
  beforePage?: () => Promise<void>;
  /** Opt-in partial-read recovery; disabled whenever `requireCompletePages` is true. */
  partialRecovery?: MessageListPartialRecovery;
  /** Returns the caller's current retained message count; recovery requires > 0. */
  retainedCount?: () => number;
}

/**
 * The single `im/v1/messages` page walker behind every message-list helper
 * below. Always pages newest -> oldest (`ByCreateTimeDesc`) so a bounded scan
 * yields the TAIL of the container; each caller decides how to cap / filter /
 * reorder. Yields each page's items (empty array when the page has none) and
 * follows `page_token` until it runs out.
 *
 * Early termination is the consumer's `break`/`return`: the generator is
 * suspended at `yield`, so no further request is issued after the consumer
 * stops — callers rely on that (e.g. a full page ends a bounded scan without
 * paying for the next one).
 */
async function* iterateMessagePages(c: any, scan: MessagePageScan): AsyncGenerator<any[], void, void> {
  const MAX_RECOVERY_EMPTY_PAGES = 8;
  let pageToken: string | undefined;
  let pageIndex = 0;
  let consecutiveEmptyPages = 0;
  const recovery = scan.requireCompletePages ? undefined : scan.partialRecovery;
  const visited = scan.requireCompletePages ? new Set<string>() : undefined;
  const seenRecoveryTokens = recovery ? new Set<string>() : undefined;
  do {
    scan.signal?.throwIfAborted();
    if (seenRecoveryTokens && pageToken) {
      if (seenRecoveryTokens.has(pageToken)) {
        const loopErr = new Error('Repeated message page token');
        const retained = scan.retainedCount?.() ?? 0;
        if (pageIndex > 0 && retained > 0) {
          recovery!.recordGap(buildMessageListPartialGap({
            failedPage: pageIndex + 1,
            pagesFetched: pageIndex,
            retainedCount: retained,
            error: loopErr,
          }), loopErr);
          return;
        }
        throw loopErr;
      }
      seenRecoveryTokens.add(pageToken);
    }
    if (scan.beforePage) {
      await scan.beforePage();
      scan.signal?.throwIfAborted();
    }
    const timeBounds = scan.containerType === 'chat' ? {
      ...(Number.isFinite(scan.startTimeMs)
        ? { start_time: String(Math.floor((scan.startTimeMs as number) / 1000)) } : {}),
      ...(Number.isFinite(scan.endTimeMs)
        ? { end_time: String(Math.ceil((scan.endTimeMs as number) / 1000)) } : {}),
    } : {};
    let res: any;
    try {
      res = await larkGet(c, '/open-apis/im/v1/messages', {
        container_id_type: scan.containerType,
        container_id: scan.containerId,
        ...timeBounds,
        page_size: scan.pageSize,
        sort_type: 'ByCreateTimeDesc',
        with_sender_name: 'true',
        ...(pageToken ? { page_token: pageToken } : {}),
      }, { timeoutMs: scan.timeoutMs, signal: scan.signal });
      scan.signal?.throwIfAborted();
      if (res.code !== 0) {
        throw larkApiError(scan.errorAction, res);
      }
    } catch (err) {
      const retained = scan.retainedCount?.() ?? 0;
      if (recovery && pageIndex > 0 && retained > 0 && isRecoverableLaterPageError(err, scan.signal)) {
        recovery.recordGap(buildMessageListPartialGap({
          failedPage: pageIndex + 1,
          pagesFetched: pageIndex,
          retainedCount: retained,
          error: err,
        }), err);
        return;
      }
      throw err;
    }

    const rawNextToken = typeof res.data?.page_token === 'string' && res.data.page_token.length > 0
      ? res.data.page_token
      : undefined;
    if (visited) {
      if (!Array.isArray(res.data?.items) || (res.data.has_more && !rawNextToken)
          || (rawNextToken && (visited.has(rawNextToken) || !res.data.items.length))) throw new Error('Incomplete message page');
      if (rawNextToken) visited.add(rawNextToken);
    }
    pageToken = recovery
      ? (res.data?.has_more === false ? undefined : rawNextToken)
      : res.data?.page_token;

    const rawItems: any[] = res.data?.items ?? [];
    for (const item of rawItems) {
      if (!item || typeof item !== 'object') continue;
      // Boundary rejection is part of the opt-in partial-read contract. Legacy
      // callers (oncall-trace followup, group-context, …) keep fetching and
      // filter container rows themselves downstream, so an unexpected foreign
      // row must not abort their scan.
      if (recovery && scan.expectedChatId && typeof item.chat_id === 'string' && item.chat_id && item.chat_id !== scan.expectedChatId) {
        throw new Error(`Message ${typeof item.message_id === 'string' ? item.message_id : '(unknown)'} belongs to a different chat`);
      }
      if (recovery && scan.containerType === 'thread' && typeof item.thread_id === 'string' && item.thread_id && item.thread_id !== scan.containerId) {
        throw new Error(`Message ${typeof item.message_id === 'string' ? item.message_id : '(unknown)'} belongs to a different thread`);
      }
    }
    const protection = new ProtectedResultStore(config.session.dataDir);
    yield rawItems.map((item: unknown) => protection.redactMessage(
      item, scan.containerType === 'chat' ? scan.containerId : undefined,
    ));
    pageIndex += 1;

    if (recovery) {
      if (res.data?.has_more === true && !pageToken) {
        const missingTokenErr = new Error('Incomplete message page: missing page_token while has_more=true');
        const retained = scan.retainedCount?.() ?? 0;
        if (retained > 0) {
          recovery.recordGap(buildMessageListPartialGap({
            failedPage: pageIndex + 1,
            pagesFetched: pageIndex,
            retainedCount: retained,
            error: missingTokenErr,
          }), missingTokenErr);
          return;
        }
        throw missingTokenErr;
      }
      if (rawItems.length === 0 && pageToken) {
        consecutiveEmptyPages += 1;
        if (consecutiveEmptyPages >= MAX_RECOVERY_EMPTY_PAGES) {
          const emptyLoopErr = new Error('Incomplete message page: too many consecutive empty pages');
          const retained = scan.retainedCount?.() ?? 0;
          if (retained > 0) {
            recovery.recordGap(buildMessageListPartialGap({
              failedPage: pageIndex + 1,
              pagesFetched: pageIndex,
              retainedCount: retained,
              error: emptyLoopErr,
            }), emptyLoopErr);
            return;
          }
          throw emptyLoopErr;
        }
      } else if (rawItems.length > 0) {
        consecutiveEmptyPages = 0;
      }
    }
  } while (pageToken);
}

/** Newest-first container walk capped at `pageSize` (unlimited when <=0 /
 *  non-finite), returned chronologically — the shared body of
 *  {@link listByThread} and {@link listChatMessages}. */
async function listContainerTail(
  c: any,
  scan: Omit<MessagePageScan, 'pageSize' | 'retainedCount'>,
  pageSize: number,
): Promise<any[]> {
  const effectiveRecovery = scan.requireCompletePages ? undefined : scan.partialRecovery;
  scan.partialRecovery?.reset();
  const allMessages: any[] = [];
  const seenIds = effectiveRecovery ? new Set<string>() : undefined;
  const unlimited = wantsUnlimitedMessages(pageSize);

  for await (const items of iterateMessagePages(c, {
    ...scan,
    pageSize: messageListRequestPageSize(pageSize),
    retainedCount: () => allMessages.length,
  })) {
    for (const item of items) {
      if (seenIds && typeof item?.message_id === 'string' && item.message_id.length > 0) {
        if (seenIds.has(item.message_id)) continue;
        seenIds.add(item.message_id);
      }
      allMessages.push(item);
    }
    if (!unlimited && allMessages.length >= pageSize) break;
  }

  // Cap to pageSize newest, then reverse to chronological for the caller.
  const result = (unlimited ? allMessages : allMessages.slice(0, pageSize)).reverse();
  if (effectiveRecovery?.gap) effectiveRecovery.updateRetainedCount(result.length);
  return result;
}

/** List thread-container messages, most-recent first but returned chronologically
 *  (oldest → newest, capped at `pageSize`). Fast path for `botmux history` in a
 *  topic session — same contract as `listChatMessages` below, and for the same
 *  reason: the caller asked for `pageSize` messages of *context*, which is the
 *  tail of the thread, not its head. A thread that has outgrown `pageSize` used
 *  to come back as its oldest N here while the chat-scope sibling returned its
 *  newest N — and the two ends are indistinguishable downstream, because both
 *  are N real messages in chronological order. */
async function listByThread(
  c: any,
  threadId: string,
  pageSize: number,
  options?: LarkRequestOptions & RecoverableMessageListOptions & { expectedChatId?: string },
): Promise<any[]> {
  return listContainerTail(
    c,
    {
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
      partialRecovery: options?.partialRecovery,
      expectedChatId: options?.expectedChatId,
      containerType: 'thread',
      containerId: threadId,
      errorAction: 'list thread messages',
    },
    pageSize,
  );
}

/** List chat-container messages, most-recent first but returned chronologically
 *  (oldest → newest, capped at `pageSize`). Used by `botmux history` for
 *  chat-scope sessions (普通群整群一会话): no thread to walk, so we walk the
 *  chat itself. We page in Desc order so a long-running chat returns its TAIL,
 *  not its head — that's the context the caller wants. The caller controls
 *  how much history they get via `pageSize`. */
export async function listChatMessages(
  larkAppId: string,
  chatId: string,
  pageSize: number = 50,
  options?: LarkRequestOptions & RecoverableMessageListOptions,
): Promise<any[]> {
  return listContainerTail(
    getBotClient(larkAppId),
    {
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
      partialRecovery: options?.partialRecovery,
      expectedChatId: chatId,
      containerType: 'chat',
      containerId: chatId,
      errorAction: 'list chat messages',
    },
    pageSize,
  );
}

export interface SessionHistoryPageOptions {
  scope: 'chat' | 'thread';
  chatId: string;
  rootMessageId?: string;
  limit?: number;
  pageToken?: string;
}

export interface SessionHistoryPageResult {
  messages: any[];
  hasMore: boolean;
  pageToken?: string;
  threadId?: string;
}

export class InvalidSessionHistoryCursorError extends Error {
  constructor() {
    super('Invalid or expired session history page token');
    this.name = 'InvalidSessionHistoryCursorError';
  }
}

// Cursors are process-bound so a daemon restart safely invalidates an open
// modal instead of accepting a client-supplied container id. HMAC authentication
// is essential: base64 alone would let a caller substitute another thread id and
// turn history pagination into a cross-topic read primitive.
const SESSION_HISTORY_CURSOR_HMAC_KEY = randomBytes(32);
const SESSION_HISTORY_CURSOR_PREFIX = 'shc1.';
const SESSION_HISTORY_CURSOR_MAX_CHARS = 8192;

interface SessionHistoryCursorPayload {
  v: 1;
  appId: string;
  scope: 'chat' | 'thread';
  chatId: string;
  rootMessageId: string;
  containerType: 'chat' | 'thread';
  containerId: string;
  filterRootId: string;
  pageToken: string;
}

function sessionHistoryCursorSignature(encoded: string): string {
  return createHmac('sha256', SESSION_HISTORY_CURSOR_HMAC_KEY).update(encoded).digest('base64url');
}

function encodeSessionHistoryCursor(
  larkAppId: string,
  options: SessionHistoryPageOptions,
  binding: { containerType: 'chat' | 'thread'; containerId: string; filterRootId?: string },
  pageToken: string,
): string {
  const payload: SessionHistoryCursorPayload = {
    v: 1,
    appId: larkAppId,
    scope: options.scope,
    chatId: options.chatId,
    rootMessageId: options.scope === 'chat' ? '' : (options.rootMessageId ?? ''),
    containerType: binding.containerType,
    containerId: binding.containerId,
    filterRootId: binding.filterRootId ?? '',
    pageToken,
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${SESSION_HISTORY_CURSOR_PREFIX}${encoded}.${sessionHistoryCursorSignature(encoded)}`;
}

function decodeSessionHistoryCursor(
  rawToken: string,
  larkAppId: string,
  options: SessionHistoryPageOptions,
): { binding: { containerType: 'chat' | 'thread'; containerId: string; filterRootId?: string }; pageToken: string } {
  const invalid = (): never => { throw new InvalidSessionHistoryCursorError(); };
  if (!rawToken || rawToken.length > SESSION_HISTORY_CURSOR_MAX_CHARS || !rawToken.startsWith(SESSION_HISTORY_CURSOR_PREFIX)) invalid();
  const parts = rawToken.slice(SESSION_HISTORY_CURSOR_PREFIX.length).split('.');
  if (parts.length !== 2) invalid();
  const [encoded, signature] = parts;
  if (!encoded || !signature || !/^[A-Za-z0-9_-]+$/.test(encoded) || !/^[A-Za-z0-9_-]+$/.test(signature)) invalid();
  const expectedSignature = sessionHistoryCursorSignature(encoded);
  const actualBytes = Buffer.from(signature, 'utf8');
  const expectedBytes = Buffer.from(expectedSignature, 'utf8');
  if (actualBytes.length !== expectedBytes.length || !timingSafeEqual(actualBytes, expectedBytes)) invalid();

  let payload: SessionHistoryCursorPayload;
  try {
    payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SessionHistoryCursorPayload;
  } catch { return invalid(); }
  const expectedRoot = options.scope === 'chat' ? '' : (options.rootMessageId ?? '');
  if (!payload || payload.v !== 1
    || payload.appId !== larkAppId || payload.scope !== options.scope
    || payload.chatId !== options.chatId || payload.rootMessageId !== expectedRoot
    || typeof payload.containerId !== 'string' || !payload.containerId
    || typeof payload.pageToken !== 'string' || !payload.pageToken
    || typeof payload.filterRootId !== 'string') invalid();

  if (options.scope === 'chat') {
    if (payload.containerType !== 'chat' || payload.containerId !== options.chatId
      || payload.filterRootId !== '' || expectedRoot !== '') invalid();
  } else if (payload.containerType === 'chat') {
    if (payload.containerId !== options.chatId || payload.filterRootId !== expectedRoot || !expectedRoot) invalid();
  } else if (payload.containerType === 'thread') {
    if (!/^omt_[A-Za-z0-9_-]+$/.test(payload.containerId) || payload.filterRootId !== '' || !expectedRoot) invalid();
  } else invalid();

  return {
    binding: {
      containerType: payload.containerType,
      containerId: payload.containerId,
      ...(payload.filterRootId ? { filterRootId: payload.filterRootId } : {}),
    },
    pageToken: payload.pageToken,
  };
}

/**
 * Fetch one cursor-paginated window of messages for a session (newest -> oldest
 * on the wire, returned chronologically oldest -> newest).
 *
 * Unlike `listContainerTail`, this never slices mid-page so the returned
 * `pageToken` lines up with the exact oldest returned message (zero gaps or
 * duplicates when loading earlier pages).
 */
export async function listSessionMessagesPage(
  larkAppId: string,
  options: SessionHistoryPageOptions,
): Promise<SessionHistoryPageResult> {
  const c = getBotClient(larkAppId);
  const targetLimit = Math.min(Math.max(Math.floor(options.limit ?? 50), 1), 200);
  const protection = new ProtectedResultStore(config.session.dataDir);

  let containerType: 'chat' | 'thread' = 'chat';
  let containerId = options.chatId;
  let filterByRootId: string | undefined;
  const rawPageToken = options.pageToken?.trim() || undefined;
  let cursor: string | undefined;

  if (rawPageToken) {
    // Reuse the exact query selected by the first page. Re-resolving the root
    // here could turn a transient thread lookup failure into a chat/thread
    // container switch while retaining an upstream cursor for the old query.
    const decoded = decodeSessionHistoryCursor(rawPageToken, larkAppId, options);
    containerType = decoded.binding.containerType;
    containerId = decoded.binding.containerId;
    filterByRootId = decoded.binding.filterRootId;
    cursor = decoded.pageToken;
  } else if (options.scope !== 'chat') {
    if (!options.rootMessageId) {
      // Fail closed: never widen a thread-scoped session missing rootMessageId to the full chat.
      return { messages: [], hasMore: false };
    }
    const resolvedThreadId = await sessionHistoryThreadIdCache.resolve({
      larkAppId,
      chatId: options.chatId,
      rootMessageId: options.rootMessageId,
    }, () => resolveThreadId(c, options.rootMessageId!));
    if (resolvedThreadId) {
      containerType = 'thread';
      containerId = resolvedThreadId;
    } else {
      filterByRootId = options.rootMessageId;
    }
  }
  const threadId = containerType === 'thread' ? containerId : undefined;

  const collected: any[] = [];
  let hasMore = false;
  const maxRequests = filterByRootId ? 12 : Math.ceil(targetLimit / LARK_MESSAGE_LIST_MAX_PAGE);

  for (let reqIdx = 0; reqIdx < maxRequests; reqIdx++) {
    const remaining = targetLimit - collected.length;
    if (remaining <= 0) break;
    // Once we have found topic matches in chat-filter fallback mode, stop scanning
    // after 6 pages so we stay responsive while preserving cursor pagination.
    if (filterByRootId && reqIdx >= 6 && collected.length > 0) break;
    const requestSize = filterByRootId
      ? LARK_MESSAGE_LIST_MAX_PAGE
      : Math.min(remaining, LARK_MESSAGE_LIST_MAX_PAGE);
    const res = await larkGet(c, '/open-apis/im/v1/messages', {
      container_id_type: containerType,
      container_id: containerId,
      page_size: requestSize,
      sort_type: 'ByCreateTimeDesc',
      with_sender_name: 'true',
      ...(cursor ? { page_token: cursor } : {}),
    });
    if (res.code !== 0) {
      throw larkApiError(containerType === 'thread' ? 'list thread messages' : 'list chat messages', res);
    }
    const pageItems = (res.data?.items ?? []).map((item: unknown) => {
      const redacted = protection.redactMessage(item, containerType === 'chat' ? containerId : undefined);
      // Mark the masked projection so the structured/cache merge treats it as a
      // security replacement and does not retain a pre-redaction card. A mask
      // that is only a temporary chat-wide pending fence gets its own transient
      // marker so a post-abort authoritative page can clear it.
      if (redacted !== item) {
        if ((redacted as { __protectionFence?: boolean }).__protectionFence === true) {
          (redacted as { __protectionFence?: boolean }).__protectionFence = true;
        } else {
          (redacted as { __protectedRedacted?: boolean }).__protectedRedacted = true;
        }
      }
      return redacted;
    });
    if (filterByRootId) {
      for (const item of pageItems) {
        if (item.message_id === filterByRootId || item.root_id === filterByRootId) {
          collected.push(item);
        }
      }
    } else {
      collected.push(...pageItems);
    }
    const nextToken = typeof res.data?.page_token === 'string' && res.data.page_token.trim()
      ? res.data.page_token.trim()
      : undefined;
    hasMore = Boolean(res.data?.has_more && nextToken);
    cursor = hasMore ? nextToken : undefined;
    if (!hasMore) break;
    if (collected.length >= targetLimit) break;
  }

  collected.reverse();
  if (filterByRootId) {
    collected.sort((a, b) => (a.create_time ?? '').localeCompare(b.create_time ?? ''));
  }

  return {
    messages: collected,
    hasMore,
    ...(hasMore && cursor ? {
      pageToken: encodeSessionHistoryCursor(larkAppId, options, {
        containerType,
        containerId,
        filterRootId: filterByRootId,
      }, cursor),
    } : {}),
    ...(threadId ? { threadId } : {}),
  };
}

export interface ChatMessageScanOptions {
  requireCompletePages?: boolean;
  threadId?: string;
  /** Lark page size per request. Clamped to the API max of 50. */
  pageSize?: number;
  /** 每页请求的 HTTP 超时（透传给 Axios）；不设置时保持 SDK 默认行为。 */
  timeoutMs?: number;
  /** 取消信号：透传给每页请求，且在翻页前检查——被取消后不再发起下一页。 */
  signal?: AbortSignal;
  /**
   * Called while scanning newest -> oldest. Returning true stops after the
   * current message has been included in the returned chronological list.
   */
  stopAfter?: (message: any, seenCount: number) => boolean;
  /** Only messages created at/after this time (Lark `start_time`, second precision:
   *  floored, so callers still filter the exact millisecond bound themselves). */
  startTimeMs?: number;
  /** Only messages created at/before this time (Lark `end_time`, ceiled to seconds). */
  endTimeMs?: number;
  /** Awaited before every page request; lets a caller pace a large scan. */
  beforePage?: () => Promise<void>;
  /** Opt-in partial-read recovery (ignored when `requireCompletePages` is true). */
  partialRecovery?: MessageListPartialRecovery;
}

/** Scan chat-container messages newest -> oldest until the caller's stop
 * condition is met, then return the scanned window chronologically. */
export async function listChatMessagesUntil(
  larkAppId: string,
  chatId: string,
  options: ChatMessageScanOptions = {},
): Promise<any[]> {
  const effectiveRecovery = options.requireCompletePages ? undefined : options.partialRecovery;
  options.partialRecovery?.reset();
  const c = getBotClient(larkAppId);
  const allMessages: any[] = [];
  const seenIds = effectiveRecovery ? new Set<string>() : undefined;
  const rawPageSize = Number.isFinite(options.pageSize) ? Math.floor(options.pageSize as number) : LARK_MESSAGE_LIST_MAX_PAGE;
  const pageSize = Math.min(Math.max(rawPageSize, 1), LARK_MESSAGE_LIST_MAX_PAGE);

  for await (const items of iterateMessagePages(c, {
    containerType: options.threadId ? 'thread' : 'chat', containerId: options.threadId ?? chatId,
    expectedChatId: chatId, pageSize, errorAction: 'list chat messages',
    requireCompletePages: options.requireCompletePages,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    startTimeMs: options.startTimeMs,
    endTimeMs: options.endTimeMs,
    beforePage: options.beforePage,
    partialRecovery: options.partialRecovery,
    retainedCount: () => allMessages.length,
  })) {
    for (const item of items) {
      if (seenIds && typeof item?.message_id === 'string' && item.message_id.length > 0) {
        if (seenIds.has(item.message_id)) continue;
        seenIds.add(item.message_id);
      }
      allMessages.push(item);
      if (options.stopAfter?.(item, allMessages.length)) {
        return allMessages.reverse();
      }
    }
  }

  const result = allMessages.reverse();
  if (effectiveRecovery?.gap) effectiveRecovery.updateRetainedCount(result.length);
  return result;
}

export interface AmbientChatMessageOptions extends LarkRequestOptions, RecoverableMessageListOptions {
  /**
   * Exclude messages at/after this timestamp (Lark create_time, milliseconds as
   * a string). Used by `/t` thread sessions to fetch the chat tail that existed
   * before the thread was opened, avoiding bot cards/replies from the new
   * thread polluting the context.
   */
  beforeCreateTime?: string;
  /** Exclude the current thread root and its replies from the chat tail. */
  excludeRootMessageId?: string;
  /** How many chat-container messages to scan before filtering. */
  scanLimit?: number;
}

function filterAmbientChatMessagesUnbounded(
  messages: any[],
  options: Pick<AmbientChatMessageOptions, 'beforeCreateTime' | 'excludeRootMessageId'> = {},
): any[] {
  const beforeMs = options.beforeCreateTime ? Number(options.beforeCreateTime) : undefined;
  const root = options.excludeRootMessageId;

  return messages.filter((m: any) => {
    if (root && (m.message_id === root || m.root_id === root)) return false;
    if (Number.isFinite(beforeMs)) {
      const createdMs = Number(m.create_time);
      // If create_time is malformed, keep the message rather than silently
      // dropping potentially useful context. Lark normally returns epoch ms.
      if (Number.isFinite(createdMs) && createdMs >= (beforeMs as number)) return false;
    }
    return true;
  });
}

export function filterAmbientChatMessages(
  messages: any[],
  pageSize: number,
  options: Pick<AmbientChatMessageOptions, 'beforeCreateTime' | 'excludeRootMessageId'> = {},
): any[] {
  const filtered = filterAmbientChatMessagesUnbounded(messages, options);
  return filtered.slice(Math.max(0, filtered.length - pageSize));
}

/**
 * List recent chat-container messages as ambient context for a thread session.
 *
 * This intentionally differs from `listChatMessages`: callers want the newest
 * `pageSize` messages AFTER filtering out the current thread and (optionally)
 * messages created after the thread root. We therefore may scan more than
 * `pageSize` items and cap only after filtering.
 */
export async function listAmbientChatMessages(
  larkAppId: string,
  chatId: string,
  pageSize: number = 50,
  options: AmbientChatMessageOptions = {},
): Promise<any[]> {
  const scanLimit = Math.max(pageSize, options.scanLimit ?? Math.min(Math.max(pageSize * 4, 50), 200));
  const raw = await listChatMessages(larkAppId, chatId, scanLimit, {
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    partialRecovery: options.partialRecovery,
  });
  const matching = filterAmbientChatMessagesUnbounded(raw, options);
  const filtered = matching.slice(Math.max(0, matching.length - pageSize));
  if (options.partialRecovery?.gap) {
    if (filtered.length === 0) {
      const cause = options.partialRecovery.error ?? new Error(options.partialRecovery.gap.reason);
      options.partialRecovery.reset();
      throw cause;
    }
    if (pageSize > 0 && matching.length >= pageSize) {
      // Earlier pages are strictly older than the newest `pageSize` matching
      // ambient messages already collected, so the requested tail is complete.
      options.partialRecovery.reset();
    } else {
      options.partialRecovery.updateRetainedCount(filtered.length);
    }
  }
  return filtered;
}

/** Fallback: scan chat messages and filter by root_id. */
async function listByChatFilter(
  c: any,
  chatId: string,
  rootMessageId: string,
  pageSize: number,
  options?: LarkRequestOptions & RecoverableMessageListOptions,
): Promise<any[]> {
  options?.partialRecovery?.reset();
  const allMessages: any[] = [];
  const seenIds = options?.partialRecovery ? new Set<string>() : undefined;
  const unlimited = wantsUnlimitedMessages(pageSize);

  for await (const items of iterateMessagePages(c, {
    containerType: 'chat',
    containerId: chatId,
    expectedChatId: chatId,
    pageSize: messageListRequestPageSize(pageSize),
    errorAction: 'list messages',
    timeoutMs: options?.timeoutMs,
    signal: options?.signal,
    partialRecovery: options?.partialRecovery,
    retainedCount: () => allMessages.length,
  })) {
    for (const item of items) {
      if (item.message_id === rootMessageId || item.root_id === rootMessageId) {
        if (seenIds && typeof item?.message_id === 'string' && item.message_id.length > 0) {
          if (seenIds.has(item.message_id)) continue;
          seenIds.add(item.message_id);
        }
        allMessages.push(item);
      }
    }
    if (!unlimited && allMessages.length >= pageSize) break;
  }

  allMessages.sort((a, b) => (a.create_time ?? '').localeCompare(b.create_time ?? ''));
  // Take the TAIL, matching `listByThread` above and the chat-scope sibling.
  // The loop above pages in Desc order and breaks on `>= pageSize`, so a single
  // 50-item page can overshoot: what we hold is the newest N+k. After the
  // ascending sort, `slice(0, pageSize)` would hand back the OLDEST N of those
  // — i.e. silently drop the newest k, which is exactly the end the caller
  // asked for. `limit > 50` always pages, and the dashboard history popover
  // defaults to 80 (`src/core/dashboard-ipc-server.ts`), so this is the common
  // path, not a corner.
  //
  // ⚠️ `Math.max(0, …)` is load-bearing, not defensive dressing: when fewer
  // than `pageSize` messages were collected — a thread shorter than the limit,
  // which is the NORMAL case — `allMessages.length - pageSize` is negative and
  // `slice(negative)` counts from the end, dropping the OLDEST messages
  // instead. Without the guard this trades a rare bug for a common one.
  // Same idiom as `filterAmbientChatMessages` above.
  const result = unlimited ? allMessages : allMessages.slice(Math.max(0, allMessages.length - pageSize));
  if (options?.partialRecovery?.gap) options.partialRecovery.updateRetainedCount(result.length);
  return result;
}

/**
 * Check which bots are in a chat.
 *
 * Two-source merge:
 * 1. **configured** — bots in `bots.json` (this daemon and sibling daemons on
 *    the same host). Probed via `isInChat` per bot; only those actually in
 *    the chat are returned. open_id is corrected via the per-app cross-ref.
 * 2. **introduce** — bots discovered passively from the `/introduce`
 *    collaboration handshake, persisted per observer × chat in
 *    `observed-bots-<larkAppId>-<chatId>.json`. Critical for external bots
 *    run by other botmux daemons (or even non-botmux bots) that aren't in
 *    our bots.json but the user wants this daemon to know about. Read with
 *    the caller's `larkAppId` so open_ids match this app's perspective.
 *
 * Configured wins on open_id collision (`source: 'configured'`); observed
 * entries fill in everyone else (`source: 'introduce'`). Observed entries
 * carry `larkAppId=""` since they don't map to any local-daemon-managed bot.
 */
export type ChatBotMember = {
  larkAppId: string;
  openId: string;
  name: string;
  displayName: string;
  source: 'configured' | 'introduce';
  /** Short capability label (team-level), for roster discovery. Configured bots only. */
  capability?: string;
  /** Whether this bot has a team-level role registered. Configured bots only. */
  hasTeamRole: boolean;
  /**
   * Whether the observing app (the `larkAppId` arg) can RELIABLY @-mention this
   * member. Lark open_id is per-app scoped, so a bot's self-reported open_id is
   * not usable by another app. Reliable only when learned via cross-ref (from
   * @mention events) or via /introduce (observed, already observer-scoped).
   */
  mentionable: boolean;
  mentionSource: 'cross-ref' | 'self' | 'observed' | 'fallback';
};

type ChatBotListApiItem = { botId: string; botName: string };
type ChatBotListApiResult =
  | { ok: true; items: ChatBotListApiItem[]; /** Raw rows dropped for missing/empty bot_id or bot_name. */ malformed: number }
  | { ok: false; reason: string; cacheable: boolean; timeoutMs?: number };

/**
 * A bot row returned directly by Feishu's live `/members/bots` endpoint.
 * Unlike {@link ChatBotMember}, this type deliberately carries no botmux-local
 * identity/provenance: `openId` is exactly the observer-scoped handle returned
 * to `larkAppId` for the current chat.
 */
export type CurrentChatBotMember = {
  openId: string;
  displayName: string;
};

/**
 * A stable configured app identity bound to the receiver-scoped open_id that
 * Feishu returned for that bot in the current chat.
 */
export type CurrentChatBotAppMapping = {
  larkAppId: string;
  subjectOpenId: string;
};

export type CurrentChatBotAppResolution =
  | { ok: true; mappings: CurrentChatBotAppMapping[] }
  | {
      ok: false;
      error:
        | 'live_membership_unavailable'
        | 'subject_lark_app_not_configured'
        | 'subject_lark_app_name_unavailable'
        | 'subject_lark_app_not_in_chat'
        | 'subject_lark_app_ambiguous';
      message: string;
      invalidSubjectLarkAppIds?: string[];
      /** 仅当实时成员查询按 listBotsApiTimeoutMs 本地超时时存在，值为当时生效的上限。 */
      timeoutMs?: number;
    };

async function listChatBotsViaMembersBots(
  larkAppId: string,
  chatId: string,
  timeoutMs: number,
): Promise<ChatBotListApiResult> {
  try {
    const c = getBotClient(larkAppId);
    const res = await withLarkCallTimeout(
      larkGet(c, `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members/bots`),
      timeoutMs,
      'list chat bot members',
    );
    if (res?.code !== 0) return { ok: false, reason: `code=${res?.code ?? 'unknown'} msg=${res?.msg ?? ''}`, cacheable: false };
    const rawItems = res?.data?.items;
    if (!Array.isArray(rawItems)) return { ok: false, reason: 'invalid_items', cacheable: true };
    const items: ChatBotListApiItem[] = [];
    let malformed = 0;
    for (const it of rawItems as any[]) {
      const botId = String(it?.bot_id ?? '').trim();
      const botName = String(it?.bot_name ?? '').trim();
      // A row missing either identity field cannot be bound or displayed; count
      // it so callers can mark the snapshot incomplete instead of treating the
      // filtered list as a complete absence proof.
      if (!botId || !botName) { malformed++; continue; }
      items.push({ botId, botName });
    }
    return { ok: true, items, malformed };
  } catch (err: any) {
    return {
      ok: false,
      reason: err?.message ?? String(err),
      cacheable: true,
      ...(err instanceof LarkCallTimeoutError ? { timeoutMs: err.timeoutMs } : {}),
    };
  }
}

/**
 * Read the current chat's bot members from Feishu and fail closed on any API
 * error. This is the authorization-grade counterpart to
 * {@link listChatBotMembers}: it NEVER consults the 30-day observed/cross-ref
 * fallback and NEVER treats a cached capability failure as membership truth.
 *
 * Keep this separate from the user-facing discovery helper. `/members/bots`
 * is still an undocumented endpoint, so discovery may degrade gracefully; a
 * permission mutation must not.
 */
export async function listCurrentChatBotMembers(
  larkAppId: string,
  chatId: string,
): Promise<CurrentChatBotMember[]> {
  const timeoutMs = config.chatBotDiscovery?.listBotsApiTimeoutMs ?? 3_000;
  const result = await listChatBotsViaMembersBots(larkAppId, chatId, timeoutMs);
  if (!result.ok) {
    throw new Error(`live_chat_bot_members_unavailable: ${result.reason}`);
  }
  return result.items.map(item => ({ openId: item.botId, displayName: item.botName }));
}

/**
 * Resolve stable configured Lark app ids to the receiver-scoped open_ids that
 * may be written to the receiver's exact chatGrant.
 *
 * This is deliberately stricter than bot discovery. Identity is accepted only
 * when all three current signals agree: the receiver's live `/members/bots`
 * row, the subject app's own `is_in_chat` result, and one exact, unique
 * `bot_name` binding from bots-info.json. Cross-reference and observed-bot
 * stores are never consulted, because either can be stale or scoped to another
 * app.
 */
export async function resolveCurrentChatBotOpenIdsByLarkAppIds(
  receiverLarkAppId: string,
  chatId: string,
  subjectLarkAppIds: string[],
): Promise<CurrentChatBotAppResolution> {
  const timeoutMs = config.chatBotDiscovery?.listBotsApiTimeoutMs ?? 3_000;
  const live = await listChatBotsViaMembersBots(receiverLarkAppId, chatId, timeoutMs);
  if (!live.ok) {
    return {
      ok: false,
      error: 'live_membership_unavailable',
      message: `live_chat_bot_members_unavailable: ${live.reason}`,
      ...(live.timeoutMs !== undefined ? { timeoutMs: live.timeoutMs } : {}),
    };
  }

  const configured = getAllBotClients({ refresh: true });
  const configuredByAppId = new Map(configured.map(entry => [entry.appId, entry]));
  const namesByAppId = new Map<string, string[]>();
  try {
    const raw = JSON.parse(readFileSync(join(config.session.dataDir, 'bots-info.json'), 'utf-8'));
    if (!Array.isArray(raw)) throw new Error('bots-info.json must contain an array');
    for (const entry of raw) {
      const appId = typeof entry?.larkAppId === 'string' ? entry.larkAppId.trim() : '';
      const botName = typeof entry?.botName === 'string' ? entry.botName.trim() : '';
      if (!appId || !botName) continue;
      const names = namesByAppId.get(appId);
      if (names) names.push(botName);
      else namesByAppId.set(appId, [botName]);
    }
  } catch (err: any) {
    return {
      ok: false,
      error: 'subject_lark_app_name_unavailable',
      message: `Unable to read a strict bot_name binding: ${err?.message ?? String(err)}`,
      invalidSubjectLarkAppIds: subjectLarkAppIds,
    };
  }

  const subjectNames = new Map<string, string>();
  for (const subjectLarkAppId of subjectLarkAppIds) {
    if (!configuredByAppId.has(subjectLarkAppId)) {
      return {
        ok: false,
        error: 'subject_lark_app_not_configured',
        message: 'Every subject app must be configured in this botmux runtime',
        invalidSubjectLarkAppIds: [subjectLarkAppId],
      };
    }
    const names = namesByAppId.get(subjectLarkAppId) ?? [];
    if (names.length !== 1) {
      return {
        ok: false,
        error: names.length === 0 ? 'subject_lark_app_name_unavailable' : 'subject_lark_app_ambiguous',
        message: names.length === 0
          ? 'Every subject app must have one non-empty bot_name in bots-info.json'
          : 'A subject app has multiple bot_name bindings in bots-info.json',
        invalidSubjectLarkAppIds: [subjectLarkAppId],
      };
    }
    subjectNames.set(subjectLarkAppId, names[0]);
  }

  // If multiple configured apps claim the requested name, probe every claimant.
  // A strict name is safe only when exactly one claimant is currently in chat
  // and it is the requested subject app.
  const candidateAppIds = new Set<string>();
  const requestedNames = new Set(subjectNames.values());
  for (const entry of configured) {
    const names = namesByAppId.get(entry.appId) ?? [];
    if (names.length === 1 && requestedNames.has(names[0])) candidateAppIds.add(entry.appId);
  }

  const inChatByAppId = new Map<string, boolean>();
  for (const appId of candidateAppIds) {
    const entry = configuredByAppId.get(appId)!;
    try {
      const res = await withLarkCallTimeout(
        larkGet(entry.client, `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members/is_in_chat`),
        timeoutMs,
        `is_in_chat for ${appId}`,
      );
      if (res?.code !== 0 || typeof res?.data?.is_in_chat !== 'boolean') {
        return {
          ok: false,
          error: 'live_membership_unavailable',
          message: `is_in_chat failed for ${appId}: code=${res?.code ?? 'unknown'} msg=${res?.msg ?? ''}`,
          invalidSubjectLarkAppIds: subjectLarkAppIds.includes(appId) ? [appId] : undefined,
        };
      }
      inChatByAppId.set(appId, res.data.is_in_chat);
    } catch (err: any) {
      return {
        ok: false,
        error: 'live_membership_unavailable',
        message: `is_in_chat failed for ${appId}: ${err?.message ?? String(err)}`,
        invalidSubjectLarkAppIds: subjectLarkAppIds.includes(appId) ? [appId] : undefined,
        ...(err instanceof LarkCallTimeoutError ? { timeoutMs: err.timeoutMs } : {}),
      };
    }
  }

  const mappings: CurrentChatBotAppMapping[] = [];
  const mappedOpenIds = new Set<string>();
  for (const subjectLarkAppId of subjectLarkAppIds) {
    const botName = subjectNames.get(subjectLarkAppId)!;
    if (inChatByAppId.get(subjectLarkAppId) !== true) {
      return {
        ok: false,
        error: 'subject_lark_app_not_in_chat',
        message: 'Every subject app must independently confirm it is in the current chat',
        invalidSubjectLarkAppIds: [subjectLarkAppId],
      };
    }
    const configuredInChatWithName = configured.filter(entry => {
      const names = namesByAppId.get(entry.appId) ?? [];
      return names.length === 1 && names[0] === botName && inChatByAppId.get(entry.appId) === true;
    });
    const liveRows = live.items.filter(item => item.botName === botName);
    if (
      configuredInChatWithName.length !== 1
      || configuredInChatWithName[0].appId !== subjectLarkAppId
      || liveRows.length !== 1
      || mappedOpenIds.has(liveRows[0]?.botId)
    ) {
      return {
        ok: false,
        error: 'subject_lark_app_ambiguous',
        message: 'Stable app identity did not bind to exactly one live bot_name row',
        invalidSubjectLarkAppIds: [subjectLarkAppId],
      };
    }
    mappings.push({ larkAppId: subjectLarkAppId, subjectOpenId: liveRows[0].botId });
    mappedOpenIds.add(liveRows[0].botId);
  }

  return { ok: true, mappings };
}

/**
 * A resolved same-deployment sibling identity: the receiver-scoped open_id
 * `senderOpenId`, proven to belong to a locally-configured bot whose stable
 * `larkAppId` and unique `botName` are returned so the caller can persist the
 * receiver's cross-ref (botName → receiver-scoped open_id).
 */
export type SiblingBotResolution =
  | { ok: true; larkAppId: string; botName: string; senderOpenId: string }
  | { ok: false; reason: string };

/**
 * Resolve a foreign-bot SENDER open_id (receiver-scoped) to a same-deployment
 * sibling, using only live authorization-grade signals — never the possibly
 * stale/uninitialized cross-ref or observed stores. This closes the cold-start
 * window where a same-machine sibling @s a receiver whose cross-ref has not yet
 * learned that sibling's receiver-scoped open_id (Lark open_id is per-app).
 *
 * Identity is accepted only when all signals agree, mirroring
 * {@link resolveCurrentChatBotOpenIdsByLarkAppIds}:
 *  1. the receiver's live `/members/bots` row carries `bot_id === senderOpenId`;
 *  2. exactly one locally-configured bot (other than the receiver) has that
 *     exact `bot_name` in bots-info.json — a unique name binding;
 *  3. that candidate app independently confirms `is_in_chat` and binds to
 *     exactly one live row for its name (the strict resolver's own re-check).
 *
 * Fails closed (returns `{ ok: false }`) on any API error, ambiguity, or name
 * collision, so the caller falls back to the `/grant` request card. Never
 * authorizes a genuine external bot: an external sender's open_id has no
 * locally-configured app of the same unique name, so step 2 fails.
 */
export async function resolveSiblingBotBySenderOpenId(
  receiverLarkAppId: string,
  chatId: string,
  senderOpenId: string | undefined,
): Promise<SiblingBotResolution> {
  if (!senderOpenId) return { ok: false, reason: 'no_sender_open_id' };

  const timeoutMs = config.chatBotDiscovery?.listBotsApiTimeoutMs ?? 3_000;
  const live = await listChatBotsViaMembersBots(receiverLarkAppId, chatId, timeoutMs);
  if (!live.ok) return { ok: false, reason: `live_membership_unavailable: ${live.reason}` };

  // 1. The sender must appear in the receiver's live bot roster by open_id.
  const liveRow = live.items.find(item => item.botId === senderOpenId);
  if (!liveRow) return { ok: false, reason: 'sender_not_in_live_roster' };
  const botName = liveRow.botName;

  // 2. Exactly one locally-configured sibling (≠ receiver) must claim that
  //    exact name. Read the controlled config fresh — a sibling appended after
  //    this process started must still be recognized (auth boundary).
  let candidateAppIds: string[] = [];
  try {
    const raw = JSON.parse(readFileSync(join(config.session.dataDir, 'bots-info.json'), 'utf-8'));
    if (!Array.isArray(raw)) throw new Error('bots-info.json must contain an array');
    const namesByAppId = new Map<string, string[]>();
    for (const entry of raw) {
      const appId = typeof entry?.larkAppId === 'string' ? entry.larkAppId.trim() : '';
      const name = typeof entry?.botName === 'string' ? entry.botName.trim() : '';
      if (!appId || !name) continue;
      const names = namesByAppId.get(appId);
      if (names) names.push(name);
      else namesByAppId.set(appId, [name]);
    }
    for (const [appId, names] of namesByAppId) {
      if (appId === receiverLarkAppId) continue;
      // Require a unique name binding for the app — an app with multiple names
      // is ambiguous and must not shortcut vetting.
      if (names.length === 1 && names[0] === botName) candidateAppIds.push(appId);
    }
  } catch (err: any) {
    return { ok: false, reason: `bots_info_unavailable: ${err?.message ?? String(err)}` };
  }
  if (candidateAppIds.length !== 1) {
    return { ok: false, reason: candidateAppIds.length === 0 ? 'no_sibling_with_name' : 'ambiguous_sibling_name' };
  }
  const candidateAppId = candidateAppIds[0];

  // 3. Delegate the strict re-check (is_in_chat + unique name + unique live
  //    row) to the auth-grade resolver, then require it to bind back to exactly
  //    the sender's open_id.
  const resolved = await resolveCurrentChatBotOpenIdsByLarkAppIds(receiverLarkAppId, chatId, [candidateAppId]);
  if (!resolved.ok) return { ok: false, reason: `strict_resolve_failed: ${resolved.error}` };
  const mapping = resolved.mappings.find(m => m.larkAppId === candidateAppId);
  if (!mapping || mapping.subjectOpenId !== senderOpenId) {
    return { ok: false, reason: 'strict_resolve_open_id_mismatch' };
  }

  return { ok: true, larkAppId: candidateAppId, botName, senderOpenId };
}

// `/members/bots` returns the observer-scoped mention handle (`bot_id`) and
// display name only. Bind botmux identity only when a configured bot has already
// been proven to be in this chat and the name match is unique, OR the item's
// observer-scoped `bot_id` equals a configured row's already-reliable open_id —
// notably the observer's own bot, whose `/members/bots` `bot_id` IS its self-view
// open_id. The open_id key guards against display-name drift between
// `/members/bots` and bots-info.json (e.g. self leaking into <available_bots> as
// a mentionable peer when its name no longer matches).
function buildChatBotsFromMembersBotsApi(
  items: ChatBotListApiItem[],
  currentLarkAppId: string,
  configured: ChatBotMember[],
  crossRef: Map<string, string>,
  norm: (s: string) => string,
): ChatBotMember[] {
  const configuredByName = new Map<string, ChatBotMember[]>();
  const configuredByOpenId = new Map<string, ChatBotMember>();
  for (const row of configured) {
    const key = norm(row.displayName);
    const arr = configuredByName.get(key);
    if (arr) arr.push(row);
    else configuredByName.set(key, [row]);
    if (row.openId) configuredByOpenId.set(row.openId, row);
  }

  const out: ChatBotMember[] = [];
  // De-duplicate raw rows by observer-scoped bot_id first, then count live
  // display names. open_id is app-scoped and two DISTINCT bots can share a
  // display name in the observer's view; when a live name is not unique,
  // name-based binding to a uniquely-named configured app would attach BOTH
  // open_ids to that one app (a false identity). Such rows may only bind via
  // the trusted open_id map below.
  const liveRows = new Map<string, ChatBotListApiItem>();
  for (const item of items) {
    if (!liveRows.has(item.botId)) liveRows.set(item.botId, item);
  }
  const liveNameCounts = new Map<string, number>();
  for (const item of liveRows.values()) {
    const key = norm(item.botName);
    liveNameCounts.set(key, (liveNameCounts.get(key) ?? 0) + 1);
  }
  for (const item of liveRows.values()) {
    const key = norm(item.botName);
    const liveNameUnique = (liveNameCounts.get(key) ?? 0) === 1;
    const matches = liveNameUnique ? (configuredByName.get(key) ?? []) : [];
    const bound = (matches.length === 1 ? matches[0] : undefined) ?? configuredByOpenId.get(item.botId);
    const crossHit = crossRef.get(key);
    const isSelf = bound?.larkAppId === currentLarkAppId;
    const mentionSource: ChatBotMember['mentionSource'] = crossHit === item.botId
      ? 'cross-ref'
      : (isSelf ? 'self' : 'observed');

    out.push({
      larkAppId: bound?.larkAppId ?? '',
      openId: item.botId,
      name: bound?.name ?? item.botName,
      displayName: item.botName,
      source: bound ? 'configured' : 'introduce',
      capability: bound?.capability,
      hasTeamRole: bound?.hasTeamRole ?? false,
      mentionable: true,
      mentionSource,
    });
  }
  return out;
}

export interface ChatBotMemberListOptions {
  /** Live-only authorization lookup: bypasses every display cache and flight. */
  strict?: boolean;
  /**
   * Opt in to the short-lived presentation cache and singleflight. Deliberately
   * off by default because invite/kickoff flows may need a fresh roster after a
   * membership mutation. Never used when `strict` is true.
   */
  cache?: boolean;
}

type ChatBotMemberListResult = { members: ChatBotMember[]; reliable: boolean };

const NON_STRICT_BOT_DISCOVERY_BUDGET_MS = 2_500;
const NON_STRICT_LEGACY_FALLBACK_MIN_MS = 500;
const BOT_MEMBER_DISPLAY_CACHE_TTL_MS = 15_000;
const BOT_MEMBER_DISPLAY_CACHE_MAX = 128;
const chatBotMemberDisplayCache = new BoundedMap<string, {
  value: ChatBotMemberListResult;
  expiresAt: number;
}>(BOT_MEMBER_DISPLAY_CACHE_MAX);
const chatBotMemberDisplayFlights = new Map<string, Promise<ChatBotMemberListResult>>();

/**
 * Bot members of a chat with a reliability flag. `reliable` is true only when the
 * dedicated `/members/bots` discovery succeeded AND every raw row carried a valid
 * bot_id + bot_name (a malformed row means the snapshot may be incomplete, so it
 * is reported unreliable even though the valid rows are returned); otherwise the
 * result is the legacy merge of locally-configured bots plus event-observed bots,
 * which is a PARTIAL list (pure remote/federation bots are absent). Callers that
 * use membership absence or name presence as evidence (e.g. invite idempotency /
 * post-invite read-back) must not treat `reliable:false` rows as a complete
 * snapshot.
 *
 * `options.strict` (from the cross-chat identity resolver) keeps the lookup
 * live-only: every row must come from this app's `/members/bots` response for
 * this exact chat; a lookup failure throws instead of falling back to cached
 * failures or observed history. The reliability flag still reflects malformed
 * raw rows.
 */
async function loadChatBotMembersWithStatus(
  larkAppId: string,
  chatId: string,
  options: ChatBotMemberListOptions = {},
): Promise<ChatBotMemberListResult> {
  // Single name-key normalizer used for EVERY cross-source name match below
  // (cross-ref ⇄ bots-info ⇄ observed). Trim-only: strips incidental leading/
  // trailing whitespace but stays case-sensitive, so two genuinely distinct bots
  // whose names differ only in case ("Claude" vs "claude") never collide.
  const norm = (s: string) => s.trim();

  // Read per-bot cross-reference: other bots' open_ids as seen by larkAppId's app.
  // This is populated from @mention data in Lark events (the only reliable source,
  // since Lark open_id is per-app scoped — a bot's self-reported open_id is
  // different from how other apps see it).
  const crossRef = new Map<string, string>();
  try {
    const crossRefPath = join(config.session.dataDir, `bot-openids-${larkAppId}.json`);
    if (existsSync(crossRefPath)) {
      const data: Record<string, string> = JSON.parse(readFileSync(crossRefPath, 'utf-8'));
      for (const [name, openId] of Object.entries(data)) {
        crossRef.set(norm(name), openId);
      }
    }
  } catch { /* ignore */ }

  // Also read bots-info.json for bot display names and as fallback
  const appIdToInfo = new Map<string, { botOpenId: string | null; botName: string | null }>();
  try {
    const infoPath = join(config.session.dataDir, 'bots-info.json');
    if (existsSync(infoPath)) {
      const entries = botsInfoObjectEntries(JSON.parse(readFileSync(infoPath, 'utf-8')))
        .filter(isBotsInfoRouteEntry);
      for (const e of entries) {
        appIdToInfo.set(e.larkAppId, {
          botOpenId: typeof e.botOpenId === 'string' ? e.botOpenId : null,
          botName: e.botName ?? null,
        });
      }
    }
  } catch { /* ignore corrupt file */ }

  const clients = getAllBotClients();
  let nonStrictDeadline = options.strict ? undefined : Date.now() + NON_STRICT_BOT_DISCOVERY_BUDGET_MS;
  const remainingMs = () => nonStrictDeadline === undefined
    ? Number.POSITIVE_INFINITY
    : nonStrictDeadline - Date.now();
  const loadConfigured = async (onlyAppIds?: ReadonlySet<string>): Promise<ChatBotMember[]> => {
    const selected = onlyAppIds ? clients.filter(({ appId }) => onlyAppIds.has(appId)) : clients;
    if (selected.length === 0 || remainingMs() <= 0) return [];
    const configuredResults = await Promise.all(
      selected.map(async ({ appId, cliId, client }): Promise<ChatBotMember | null> => {
        try {
          const probeBudgetMs = remainingMs();
          if (probeBudgetMs <= 0) return null;
          const probe = larkGet(client, `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members/is_in_chat`);
          const res = options.strict
            ? await probe
            : await withLarkCallTimeout(probe, probeBudgetMs, `is_in_chat for ${appId}`);
          if (res.code === 0 && res.data?.is_in_chat) {
            const info = appIdToInfo.get(appId);
            // Prefer cross-reference (correct per-app open_id), fall back to self-seen
            const crossHit = info?.botName ? crossRef.get(norm(info.botName)) : undefined;
            const openId = crossHit ?? info?.botOpenId ?? appId;
            const isSelf = appId === larkAppId;
            // Reliable @-mention only when the per-app open_id was learned via
            // cross-ref; self-view open_id (info.botOpenId) is wrong for OTHER
            // apps, and the appId fallback is no handle at all. Self is always fine.
            const mentionSource: ChatBotMember['mentionSource'] = crossHit
              ? 'cross-ref'
              : (info?.botOpenId ? 'self' : 'fallback');
            const mentionable = isSelf || mentionSource === 'cross-ref';
            return {
              larkAppId: appId,
              openId,
              name: cliId,
              displayName: info?.botName ?? cliId,
              source: 'configured',
              capability: getBotCapability(config.session.dataDir, appId) ?? undefined,
              hasTeamRole: resolveTeamRoleFile(appId) !== null,
              mentionable,
              mentionSource,
            };
          }
        } catch (err) {
          logger.debug(`isInChat check failed for ${appId}: ${formatLarkError(err) ?? err}`);
        }
        return null;
      }),
    );
    return configuredResults.filter((r): r is ChatBotMember => r !== null);
  };

  if (options.strict) {
    // Explicit cross-chat identity lookups are live-only: every returned openId
    // must come from this app's /members/bots response for this exact chat. Never
    // fall back to shared self-scoped registry identities or observed history.
    const configured = await loadConfigured();
    const discovery = config.chatBotDiscovery;
    const apiResult = await listChatBotsViaMembersBots(larkAppId, chatId, discovery?.listBotsApiTimeoutMs ?? 3_000);
    if (!apiResult.ok) throw new Error(`live members/bots lookup failed for ${larkAppId} in ${chatId}: ${apiResult.reason}`);
    return {
      members: buildChatBotsFromMembersBotsApi(apiResult.items, larkAppId, configured, crossRef, norm),
      reliable: apiResult.malformed === 0,
    };
  }

  const discovery = config.chatBotDiscovery;
  if (discovery?.listBotsApiEnabled) {
    const failureKey = larkAppId;
    const cachedFailure = listBotsApiFailures.get(failureKey);
    const now = Date.now();
    if (cachedFailure && cachedFailure.expiresAt > now) {
      logger.debug(`members/bots disabled by recent failure for ${larkAppId}: ${cachedFailure.reason}`);
    } else {
      if (cachedFailure) listBotsApiFailures.delete(failureKey);
      // One observer-scoped live call is the primary discovery path. Configured
      // probes afterwards are limited to rows that can actually bind metadata;
      // unrelated bots are never blindly fanned out before this API.
      const apiTimeoutMs = Math.max(1, Math.min(discovery.listBotsApiTimeoutMs, remainingMs()));
      const apiResult = await listChatBotsViaMembersBots(larkAppId, chatId, apiTimeoutMs);
      if (apiResult.ok) {
        listBotsApiFailures.delete(failureKey);
        const liveNames = new Set(apiResult.items.map(item => norm(item.botName)));
        const liveOpenIds = new Set(apiResult.items.map(item => item.botId));
        const candidateAppIds = new Set(clients.filter(({ appId, cliId }) => {
          const info = appIdToInfo.get(appId);
          const crossHit = info?.botName ? crossRef.get(norm(info.botName)) : undefined;
          return Boolean(
            liveNames.has(norm(info?.botName ?? cliId))
            || (info?.botOpenId && liveOpenIds.has(info.botOpenId))
            || (crossHit && liveOpenIds.has(crossHit)),
          );
        }).map(({ appId }) => appId));
        const configured = await loadConfigured(candidateAppIds);
        return {
          members: buildChatBotsFromMembersBotsApi(apiResult.items, larkAppId, configured, crossRef, norm),
          // Malformed raw rows were dropped: the list is not a complete snapshot.
          reliable: apiResult.malformed === 0,
        };
      }
      // A hung primary used to leave zero time for healthy legacy probes. Keep
      // the overall non-strict path bounded (at most 3s with the default slice)
      // while reserving a short fallback window after a primary failure.
      const failedAt = Date.now();
      nonStrictDeadline = Math.max(nonStrictDeadline ?? failedAt, failedAt + NON_STRICT_LEGACY_FALLBACK_MIN_MS);
      if (apiResult.cacheable) {
        listBotsApiFailures.set(failureKey, { reason: apiResult.reason, expiresAt: now + LIST_BOTS_API_FAILURE_TTL_MS });
      }
      logger.warn(`members/bots failed for ${larkAppId} in ${chatId}; falling back to legacy bot discovery: ${apiResult.reason}`);
    }
  }

  const configured = await loadConfigured();

  // Merge observed entries (from /introduce), scoped to the caller's observer
  // app so open_ids match how THIS daemon should @-mention them (open_id is
  // per-app scoped). Two cases:
  //   1) An observed entry uniquely matches a configured row by display name AND
  //      that row isn't already a reliable cross-ref handle → UPGRADE it in
  //      place: adopt the observed (observer-scoped) open_id and mark it
  //      reliably mentionable, while keeping larkAppId/capability/hasTeamRole.
  //      (A configured peer's own open_id is its self-view — wrong for us to @.)
  //   2) Otherwise (no/ambiguous match) → append as an external bot.
  try {
    const observedList = listObservedBots(config.session.dataDir, larkAppId, chatId);
    const latestObservedByName = new Map<string, (typeof observedList)[number]>();
    for (const o of observedList) {
      const k = norm(o.name);
      const existing = latestObservedByName.get(k);
      if (!existing || o.lastSeenAt > existing.lastSeenAt) {
        latestObservedByName.set(k, o);
      }
    }
    const seenOpenIds = new Set(configured.map(b => b.openId));
    const byName = new Map<string, number[]>();
    configured.forEach((b, i) => {
      const k = norm(b.displayName);
      const arr = byName.get(k);
      if (arr) arr.push(i); else byName.set(k, [i]);
    });

    for (const o of latestObservedByName.values()) {
      const crossHit = crossRef.get(norm(o.name));
      const openId = crossHit ?? o.openId;
      const mentionSource: ChatBotMember['mentionSource'] = crossHit ? 'cross-ref' : 'observed';
      if (seenOpenIds.has(openId)) continue;
      const matches = byName.get(norm(o.name)) ?? [];
      if (matches.length === 1) {
        const row = configured[matches[0]];
        // Upgrade only if not already a reliable cross-ref handle.
        if (row.mentionSource !== 'cross-ref') {
          configured[matches[0]] = { ...row, openId, mentionable: true, mentionSource };
          seenOpenIds.add(openId);
        }
        continue; // matched → never also append as an external duplicate
      }
      configured.push({
        larkAppId: '',
        openId,
        name: o.name,
        displayName: o.name,
        source: 'introduce',
        hasTeamRole: false,
        mentionable: true,
        mentionSource,
      });
      seenOpenIds.add(openId);
    }
  } catch (err) {
    logger.debug(`Failed to load observed bots for ${chatId}: ${err}`);
  }

  return { members: configured, reliable: false };
}

/**
 * Non-strict display reads may explicitly share a short-lived result and one
 * in-flight request per observer/chat. Strict lookups always take the uncached
 * live-only path above, even when a display entry for the same key exists.
 */
export async function listChatBotMembersWithStatus(
  larkAppId: string,
  chatId: string,
  options: ChatBotMemberListOptions = {},
): Promise<ChatBotMemberListResult> {
  if (options.strict || options.cache !== true) {
    return loadChatBotMembersWithStatus(larkAppId, chatId, options);
  }

  const key = `${larkAppId}:${chatId}`;
  const cached = chatBotMemberDisplayCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  if (cached) chatBotMemberDisplayCache.delete(key);

  const existing = chatBotMemberDisplayFlights.get(key);
  if (existing) return existing;

  const pending = loadChatBotMembersWithStatus(larkAppId, chatId, options);
  const tracked = pending.then(value => {
    chatBotMemberDisplayCache.set(key, {
      value,
      expiresAt: Date.now() + BOT_MEMBER_DISPLAY_CACHE_TTL_MS,
    });
    return value;
  }).finally(() => {
    if (chatBotMemberDisplayFlights.get(key) === tracked) {
      chatBotMemberDisplayFlights.delete(key);
    }
  });
  chatBotMemberDisplayFlights.set(key, tracked);
  return tracked;
}

/** Bot members of a chat (legacy entries-only shape). Use
 *  {@link listChatBotMembersWithStatus} when absence is used as evidence.
 *  Forwards `options.strict` (live-only lookup) to the status-aware implementation. */
export async function listChatBotMembers(
  larkAppId: string,
  chatId: string,
  options: ChatBotMemberListOptions = {},
): Promise<ChatBotMember[]> {
  return (await listChatBotMembersWithStatus(larkAppId, chatId, options)).members;
}

/** Current application only. Throws on missing scope/unknown membership. */
/** Strict chat facts for an authorization gate: throws on any provider failure
 *  or an unclassifiable chat, never guesses a default. */
export async function getChatRoutingFactsWithClient(
  client: ReturnType<typeof getBotClient>,
  chatId: string,
): Promise<{ external: boolean; mode: 'group' | 'p2p' }> {
  const res: any = await larkGet(client, `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}`);
  if (res.code !== 0) throw larkApiError('get chat', res);
  const rawMode = String(res.data?.chat_mode ?? '').toLowerCase();
  const mode = rawMode === 'p2p' ? 'p2p' : rawMode === 'group' || rawMode === 'topic' ? 'group' : null;
  if (!mode || typeof res.data?.external !== 'boolean') throw new Error('chat_facts_unknown');
  return { external: res.data.external, mode };
}

export async function getChatRoutingFacts(
  larkAppId: string,
  chatId: string,
): Promise<{ external: boolean; mode: 'group' | 'p2p' }> {
  return getChatRoutingFactsWithClient(getBotClient(larkAppId), chatId);
}

/** Native invite links let non-members join without BotMux user authorization. */
export async function getChatInviteLink(larkAppId: string, chatId: string): Promise<string> {
  const response = await getBotClient(larkAppId).request({
    method: 'POST', url: `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/link`,
    data: { validity_period: 'permanently' }, ...larkRequestDeadline({ timeoutMs: 10_000 }),
  });
  if (response.code !== 0 || !response.data?.is_permanent || !response.data.share_link) {
    throw new Error('人工群入群邀请暂不可用，请确认机器人在人工群中并有分享群权限');
  }
  const link = new URL(response.data.share_link);
  const brand = normalizeBrand(getBot(larkAppId).config.brand);
  const officialHost = link.hostname === larkHosts(brand).applink
    || (brand === 'feishu' && link.hostname === 'applink.larkoffice.com');
  if (link.protocol !== 'https:' || !officialHost
    || link.pathname !== '/client/chat/chatter/add_by_link' || !link.searchParams.get('link_token')
    || link.username || link.password) throw new Error('人工群未返回有效入群邀请');
  return response.data.share_link;
}

async function probeBotInChat(client: unknown, chatId: string): Promise<boolean> {
  const response: any = await larkGet(client, `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members/is_in_chat`);
  if (response.code !== 0 && response.code !== undefined) throw larkApiError('check bot chat membership', response);
  if (typeof response.data?.is_in_chat !== 'boolean') throw new Error('chat_membership_unknown');
  return response.data.is_in_chat;
}

export async function isCurrentBotInChat(larkAppId: string, chatId: string): Promise<boolean> {
  return probeBotInChat(getBotClient(larkAppId), chatId);
}
