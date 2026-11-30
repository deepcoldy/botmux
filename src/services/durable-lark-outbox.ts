import type { SendMessageFn, ReplyMessageFn } from '../cli/send-dispatch.js';
import { describeSendFailure } from '../cli/send-dispatch.js';
import type { ManagedHookOrigin } from './hook-runner.js';
import type { DurableJson, DurableOutboxMessage, DurableOutboxRecord, DurableOutboxStore } from './durable-coordination.js';
import type {
  DurableOutboxDeliveryContext,
  DurableOutboxDeliveryResult,
} from './durable-outbox-pump.js';
import { classifyFeishuError } from '../workflows/hostExecutors/feishu-send.js';
import { MessageUpdateExpiredError, MessageWithdrawnError } from '../im/lark/client.js';
import { isLarkContentAuditError } from '../im/lark/content-audit.js';
import {
  extractLarkBusinessCode,
  isInvalidUserResourceLarkError,
  LARK_CODE_CARD_CONTENT_REJECTED,
  LARK_CODE_CHAT_SEND_RESTRICTED,
  LARK_CODE_CROSS_APP_OPEN_ID,
  LARK_CODE_MESSAGE_CONTENT_TOO_LARGE,
  LARK_CODE_MESSAGE_INVALID_PARAM,
  LARK_CODE_MESSAGE_UPDATE_EXPIRED,
  LARK_CODE_MESSAGE_WITHDRAWN,
  LARK_CODE_TOPIC_NOT_FOUND,
  LARK_CODE_USER_OUT_OF_AVAILABILITY,
  larkChatUnavailableCode,
} from '../im/lark/lark-errors.js';
import { TopicSendError } from '../cli/topic-send-guard.js';
import { PROVIDER_TTL_MS } from '../workflows/shared/provider-reconciler.js';

export const DURABLE_LARK_OUTBOX_VERSION = 1 as const;
export const LARK_OUTBOX_IDEMPOTENCY_TTL_MS = PROVIDER_TTL_MS['feishu-im'];
const DEFAULT_RETRY_DELAYS_MS = [1_000, 5_000, 15_000] as const;
const IDEMPOTENCY_EXPIRY_GUARD_MS = 60_000;
const MAX_CONTENT_BYTES = 1024 * 1024;
const MAX_HOOK_CONTEXT_BYTES = 32 * 1024;
const UUID_RE = /^[A-Za-z0-9_-]{1,50}$/;

export type DurableLarkOutboxTarget =
  | { kind: 'send'; chatId: string }
  | { kind: 'reply'; messageId: string; replyInThread: boolean }
  | { kind: 'update'; messageId: string };

export type DurableLarkOutboxFallbackTarget = Exclude<DurableLarkOutboxTarget, { kind: 'update' }>;

export interface DurableLarkOutboxTerminalUpdateFallback {
  target: DurableLarkOutboxFallbackTarget;
  providerUuid: string;
}

export interface DurableLarkOutboxEnvelope {
  version: typeof DURABLE_LARK_OUTBOX_VERSION;
  type: 'botmux.lark.outbound';
  messageId: string;
  larkAppId: string;
  target: DurableLarkOutboxTarget;
  content: string;
  msgType: string;
  providerUuid: string;
  terminalUpdateFallback?: DurableLarkOutboxTerminalUpdateFallback;
  hookContext?: { [key: string]: DurableJson };
}

export interface DurableLarkOutboxInput {
  messageId: string;
  sessionKey: string;
  larkAppId: string;
  target: DurableLarkOutboxTarget;
  content: string;
  msgType?: string;
  providerUuid: string;
  terminalUpdateFallback?: DurableLarkOutboxTerminalUpdateFallback;
  hookContext?: Record<string, unknown>;
  visibleAt?: number;
  createdAt?: number;
}

export interface DurableLarkHookAuthority {
  /** Runs after provider acceptance and immediately before the distinct hook. */
  beforeHook: () => void | Promise<void>;
  /** Frozen origin for the read-isolated hook forwarding path. */
  hookOrigin?: ManagedHookOrigin;
}

export interface DurableLarkOutboxDeliveryOptions {
  now?: () => number;
  retryDelaysMs?: readonly number[];
  /** Revalidate Session/epoch authority immediately before each provider call. */
  beforeEffect?: (
    envelope: DurableLarkOutboxEnvelope,
    context: DurableOutboxDeliveryContext,
  ) => void | Promise<void>;
  /** Resolve a post-provider hook fence. Absence suppresses hooks fail-closed. */
  hookAuthority?: (
    envelope: DurableLarkOutboxEnvelope,
    context: DurableOutboxDeliveryContext,
  ) => DurableLarkHookAuthority | Promise<DurableLarkHookAuthority>;
}

export interface DurableLarkOutboxDeps {
  sendMessage: SendMessageFn;
  replyMessage: ReplyMessageFn;
  updateMessage?: (
    larkAppId: string,
    messageId: string,
    content: string,
  ) => Promise<void | boolean>;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function nonempty(value: unknown, name: string, maximum: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum || /[\r\n\0]/.test(value)) {
    throw new Error(`${name} must contain bounded non-empty text`);
  }
  return value;
}

function timestamp(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a non-negative safe integer`);
  return value;
}

function content(value: unknown): string {
  if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > MAX_CONTENT_BYTES) {
    throw new Error('durable Lark outbox content exceeds the supported byte limit');
  }
  return value;
}

function providerUuid(value: unknown): string {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw new Error('durable Lark outbox providerUuid must be 1..50 URL-safe characters');
  }
  return value;
}

function durableObject(value: unknown, name: string, maximumBytes: number): { [key: string]: DurableJson } {
  const source = record(value);
  if (!source) throw new Error(`${name} must be a JSON object`);
  const encoded = JSON.stringify(source);
  if (Buffer.byteLength(encoded, 'utf8') > maximumBytes) throw new Error(`${name} exceeds the supported byte limit`);
  return JSON.parse(encoded) as { [key: string]: DurableJson };
}

function target(value: unknown): DurableLarkOutboxTarget {
  const item = record(value);
  if (item?.kind === 'send') {
    const chatId = nonempty(item.chatId, 'durable Lark chatId', 256);
    if (!chatId.startsWith('oc_')) throw new Error('durable Lark send target must be a chat id');
    return { kind: 'send', chatId };
  }
  if (item?.kind === 'reply') {
    const messageId = nonempty(item.messageId, 'durable Lark reply messageId', 256);
    if (!messageId.startsWith('om_')) throw new Error('durable Lark reply target must be a message id');
    if (typeof item.replyInThread !== 'boolean') throw new Error('durable Lark reply target requires replyInThread');
    return { kind: 'reply', messageId, replyInThread: item.replyInThread };
  }
  if (item?.kind === 'update') {
    const messageId = nonempty(item.messageId, 'durable Lark update messageId', 256);
    if (!messageId.startsWith('om_')) throw new Error('durable Lark update target must be a message id');
    return { kind: 'update', messageId };
  }
  throw new Error('durable Lark outbox target is invalid');
}

function terminalUpdateFallback(
  value: unknown,
  primaryTarget: DurableLarkOutboxTarget,
): DurableLarkOutboxTerminalUpdateFallback | undefined {
  if (value === undefined) return undefined;
  if (primaryTarget.kind !== 'update') {
    throw new Error('durable Lark terminal update fallback requires an update target');
  }
  const item = record(value);
  if (!item) throw new Error('durable Lark terminal update fallback is invalid');
  const fallbackTarget = target(item.target);
  if (fallbackTarget.kind === 'update') {
    throw new Error('durable Lark terminal update fallback must send or reply');
  }
  return {
    target: fallbackTarget,
    providerUuid: providerUuid(item.providerUuid),
  };
}

function envelope(value: unknown): DurableLarkOutboxEnvelope {
  const item = record(value);
  if (item?.version !== DURABLE_LARK_OUTBOX_VERSION || item.type !== 'botmux.lark.outbound') {
    throw new Error('durable Lark outbox envelope version/type is invalid');
  }
  const messageId = nonempty(item.messageId, 'durable Lark messageId', 256);
  const larkAppId = nonempty(item.larkAppId, 'durable Lark app id', 256);
  if (!larkAppId.startsWith('cli_')) throw new Error('durable Lark app id is invalid');
  const msgType = nonempty(item.msgType, 'durable Lark message type', 64);
  const parsedTarget = target(item.target);
  const fallback = terminalUpdateFallback(item.terminalUpdateFallback, parsedTarget);
  return {
    version: DURABLE_LARK_OUTBOX_VERSION,
    type: 'botmux.lark.outbound',
    messageId,
    larkAppId,
    target: parsedTarget,
    content: content(item.content),
    msgType,
    providerUuid: providerUuid(item.providerUuid),
    ...(fallback ? { terminalUpdateFallback: fallback } : {}),
    ...(item.hookContext === undefined
      ? {}
      : { hookContext: durableObject(item.hookContext, 'durable Lark hookContext', MAX_HOOK_CONTEXT_BYTES) }),
  };
}

export function durableLarkOutboxMessage(input: DurableLarkOutboxInput): DurableOutboxMessage {
  const createdAt = timestamp(input.createdAt ?? Date.now(), 'createdAt');
  const visibleAt = timestamp(input.visibleAt ?? createdAt, 'visibleAt');
  const value: DurableLarkOutboxEnvelope = envelope({
    version: DURABLE_LARK_OUTBOX_VERSION,
    type: 'botmux.lark.outbound',
    messageId: input.messageId,
    larkAppId: input.larkAppId,
    target: input.target,
    content: input.content,
    msgType: input.msgType ?? 'text',
    providerUuid: input.providerUuid,
    ...(input.terminalUpdateFallback
      ? { terminalUpdateFallback: input.terminalUpdateFallback }
      : {}),
    ...(input.hookContext ? { hookContext: input.hookContext } : {}),
  });
  return {
    messageId: value.messageId,
    sessionKey: nonempty(input.sessionKey, 'durable Lark sessionKey', 1_024),
    payload: value as unknown as DurableJson,
    visibleAt,
    createdAt,
  };
}

export function parseDurableLarkOutboxRecord(record: DurableOutboxRecord): DurableLarkOutboxEnvelope {
  const parsed = envelope(record.payload);
  if (parsed.messageId !== record.messageId) {
    throw new Error('durable Lark outbox message identity does not match its row');
  }
  return parsed;
}

/** Re-uploading identical bytes can issue a new Lark file key. Present the
 * first key to normal fenced enqueue so retries after daemon takeover join
 * the same publication. All other envelope fields still undergo conflict checks. */
export async function durableReplyFileContent(
  store: Pick<DurableOutboxStore, 'readOutbox'>, messageId: string, digest: string, proposed: string,
): Promise<string> {
  const prior = await store.readOutbox(messageId);
  if (!prior) return proposed;
  const parsed = parseDurableLarkOutboxRecord(prior);
  return parsed.msgType === 'file' && parsed.hookContext?.replyFileDigest === digest
    ? parsed.content : proposed;
}

function retryAt(
  record: DurableOutboxRecord,
  attempt: number,
  now: number,
  delays: readonly number[],
): number | undefined {
  const delay = delays[Math.min(Math.max(0, attempt - 1), delays.length - 1)];
  if (!Number.isSafeInteger(delay) || delay < 0) return undefined;
  const visibleAt = now + delay;
  const expiresAt = record.createdAt + LARK_OUTBOX_IDEMPOTENCY_TTL_MS;
  return visibleAt < expiresAt - IDEMPOTENCY_EXPIRY_GUARD_MS ? visibleAt : undefined;
}

/**
 * Decide how to reconcile a row that stayed ambiguous at the head of its
 * Session. Re-attempting is safe only while Lark still dedupes its provider
 * UUID (send / reply, and the fallback send of a terminal update); a plain card
 * PATCH is idempotent and may always be re-applied. Past the window the
 * outcome can never be learned, so the row is abandoned to release the FIFO.
 */
export function reconcileAmbiguousLarkOutbox(
  record: DurableOutboxRecord,
  now: number,
): { kind: 'retry' } | { kind: 'abandon'; reason: string } {
  let parsed: DurableLarkOutboxEnvelope;
  try {
    parsed = parseDurableLarkOutboxRecord(record);
  } catch (error) {
    return {
      kind: 'abandon',
      reason: `invalid durable Lark payload: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (parsed.target.kind === 'update' && !parsed.terminalUpdateFallback) {
    return now < record.createdAt + LARK_OUTBOX_IDEMPOTENCY_TTL_MS - IDEMPOTENCY_EXPIRY_GUARD_MS
      ? { kind: 'retry' }
      : { kind: 'abandon', reason: 'card update retry window is exhausted; abandoning to unblock session FIFO' };
  }
  return now < record.createdAt + LARK_OUTBOX_IDEMPOTENCY_TTL_MS - IDEMPOTENCY_EXPIRY_GUARD_MS
    ? { kind: 'retry' }
    : { kind: 'abandon', reason: 'provider UUID dedupe window is exhausted; delivery outcome stays unknown' };
}

/** Receipt reason of a row Lark refused because the bot is out of the chat or
 * the chat is gone: nothing was sent, and nothing ever can be. */
export const DURABLE_LARK_CHAT_UNAVAILABLE = 'chat_unavailable';

export function isChatUnavailableReceipt(receipt: unknown): boolean {
  return !!receipt && typeof receipt === 'object' && !Array.isArray(receipt)
    && (receipt as Record<string, unknown>).disposition === 'discarded'
    && (receipt as Record<string, unknown>).reason === DURABLE_LARK_CHAT_UNAVAILABLE;
}

export function isDiscardedLarkOutboxReceipt(receipt: unknown): boolean {
  return !!receipt && typeof receipt === 'object' && !Array.isArray(receipt)
    && (receipt as Record<string, unknown>).disposition === 'discarded';
}

/** Human-safe error string when an outbox row settled as `discarded`, or
 *  `undefined` when the receipt is not a discarded settlement. */
export function discardedLarkOutboxError(receipt: unknown): string | undefined {
  if (!isDiscardedLarkOutboxReceipt(receipt)) return undefined;
  const item = receipt as Record<string, unknown>;
  const reason = typeof item.reason === 'string' ? item.reason : 'discarded';
  const codeSuffix = typeof item.larkCode === 'number' ? ` (code: ${item.larkCode})` : '';
  switch (reason) {
    case DURABLE_LARK_CHAT_UNAVAILABLE:
      return 'the bot is no longer in this chat, or the chat was disbanded';
    case 'message_withdrawn':
      return `the target message has been withdrawn${codeSuffix}`;
    case 'message_update_expired':
      return `the target message passed Lark's edit window${codeSuffix}`;
    case 'topic_unavailable':
      return `the target topic is unavailable or withdrawn${codeSuffix}`;
    case 'invalid_user_resource':
      return `card contains an invalid user mention${codeSuffix}`;
    case 'cross_app_open_id':
      return `mention open_id belongs to another Lark app${codeSuffix}`;
    case 'card_content_rejected':
      return `Lark rejected the card content${codeSuffix}`;
    case 'invalid_parameter':
      return `Lark rejected an invalid message parameter${codeSuffix}`;
    case 'content_too_large':
      return `message content exceeds Lark size limit${codeSuffix}`;
    case 'content_audit_rejected':
      return `message rejected by Lark content audit${codeSuffix}`;
    case 'chat_send_restricted':
      return `group settings do not allow the bot to send messages${codeSuffix}`;
    case 'recipient_unavailable':
      return `recipient is outside the bot availability scope${codeSuffix}`;
    default:
      return `Lark deterministically refused the message (${reason})${codeSuffix}`;
  }
}

/**
 * Classify Feishu IM rejections that are BOTH:
 *   1. **Side-effect-free**: Feishu rejected the request during parameter,
 *      target, permission, DLP, or card-schema validation before creating or
 *      patching any message; AND
 *   2. **Deterministic for this frozen outbox row**: re-sending the exact same
 *      persisted payload/target within the 59-minute UUID window will fail
 *      identically and would only stall later FIFO messages in the Session.
 *
 * Strictly excluded (must remain `retry` or `ambiguous`, NEVER `discarded`):
 *   - Timeouts (`ECONNABORTED`, `ETIMEDOUT`), `ECONNRESET`, socket hang-ups,
 *     HTTP 5xx, and Feishu `2200` internal errors: server commit is unknown.
 *   - Rate-limit / in-flight codes (`429`, `230020`, `230049` "message is being
 *     sent", `99991400`, `99991663`): transient or actively in flight.
 *   - App-level capability/scope misconfiguration (`99991672`, `230006`) and any
 *     unlisted/unknown business code: fail closed to `ambiguous` so we never
 *     silently drop messages when side-effect absence is unproven.
 */
export function classifyDeterministicLarkOutboxRefusal(
  error: unknown,
  targetKind: DurableLarkOutboxTarget['kind'],
): { reason: string; larkCode?: number } | undefined {
  const unavailableCode = larkChatUnavailableCode(error);
  if (unavailableCode !== undefined) {
    return { reason: DURABLE_LARK_CHAT_UNAVAILABLE, larkCode: unavailableCode };
  }
  if (error instanceof TopicSendError && error.code === 'TOPIC_SEND_BLOCKED') {
    return { reason: 'topic_unavailable' };
  }
  const code = extractLarkBusinessCode(error);
  if (error instanceof MessageWithdrawnError || code === LARK_CODE_MESSAGE_WITHDRAWN) {
    return {
      reason: 'message_withdrawn',
      ...(code !== undefined ? { larkCode: code } : targetKind === 'update' ? {} : { larkCode: LARK_CODE_MESSAGE_WITHDRAWN }),
    };
  }
  if (targetKind === 'update'
      && (error instanceof MessageUpdateExpiredError || code === LARK_CODE_MESSAGE_UPDATE_EXPIRED)) {
    return {
      reason: 'message_update_expired',
      ...(code !== undefined ? { larkCode: code } : {}),
    };
  }
  if (code === LARK_CODE_TOPIC_NOT_FOUND) {
    return { reason: 'topic_unavailable', larkCode: code };
  }
  if (isInvalidUserResourceLarkError(error)) {
    return {
      reason: code === LARK_CODE_CROSS_APP_OPEN_ID ? 'cross_app_open_id' : 'invalid_user_resource',
      ...(code !== undefined ? { larkCode: code } : {}),
    };
  }
  if (code === LARK_CODE_CARD_CONTENT_REJECTED) {
    return { reason: 'card_content_rejected', larkCode: code };
  }
  if (code === LARK_CODE_MESSAGE_INVALID_PARAM) {
    return { reason: 'invalid_parameter', larkCode: code };
  }
  if (code === LARK_CODE_MESSAGE_CONTENT_TOO_LARGE) {
    return { reason: 'content_too_large', larkCode: code };
  }
  if (isLarkContentAuditError(error)) {
    return {
      reason: 'content_audit_rejected',
      ...(code !== undefined ? { larkCode: code } : {}),
    };
  }
  if (code === LARK_CODE_CHAT_SEND_RESTRICTED) {
    return { reason: 'chat_send_restricted', larkCode: code };
  }
  if (code === LARK_CODE_USER_OUT_OF_AVAILABILITY) {
    return { reason: 'recipient_unavailable', larkCode: code };
  }
  return undefined;
}

/** Deliver one already-attempting durable row through existing Lark clients. */
export async function deliverDurableLarkOutbox(
  record: DurableOutboxRecord,
  context: DurableOutboxDeliveryContext,
  deps: DurableLarkOutboxDeps,
  options: DurableLarkOutboxDeliveryOptions = {},
): Promise<DurableOutboxDeliveryResult> {
  let parsed: DurableLarkOutboxEnvelope;
  try {
    parsed = parseDurableLarkOutboxRecord(record);
  } catch (error) {
    return {
      kind: 'ambiguous',
      error: `invalid durable Lark payload: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const now = options.now ?? Date.now;
  const delays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const safeRetry = (error: string, proof: 'no_side_effect' | 'stable_target_idempotency') => {
    const visibleAt = retryAt(record, context.attempt.attempt, now(), delays);
    return visibleAt === undefined
      ? { kind: 'ambiguous' as const, error: `${error}; provider UUID dedupe window is exhausted` }
      : { kind: 'retry' as const, visibleAt, error, proof };
  };

  if (context.signal.aborted) {
    return safeRetry('delivery aborted before provider invocation', 'no_side_effect');
  }

  let hookAuthority: DurableLarkHookAuthority | undefined;
  try {
    await options.beforeEffect?.(parsed, context);
    if (context.attempt.attempt === 1 && options.hookAuthority) {
      hookAuthority = await options.hookAuthority(parsed, context);
    }
  } catch (error) {
    return safeRetry(
      `delivery authority unavailable before provider invocation: ${describeSendFailure(error)}`,
      'no_side_effect',
    );
  }
  if (context.signal.aborted) {
    return safeRetry('delivery aborted after authority check and before provider invocation', 'no_side_effect');
  }

  const hookContext = parsed.hookContext as Record<string, unknown> | undefined;
  const outboundOptions = context.attempt.attempt > 1 || !hookAuthority
    ? { suppressHook: true as const }
    : {
        beforeHook: hookAuthority.beforeHook,
        ...(hookAuthority.hookOrigin ? { hookOrigin: hookAuthority.hookOrigin } : {}),
      };

  try {
    const providerMessageId = parsed.target.kind === 'send'
      ? await deps.sendMessage(
          parsed.larkAppId,
          parsed.target.chatId,
          parsed.content,
          parsed.msgType,
          parsed.providerUuid,
          hookContext,
          outboundOptions,
        )
      : parsed.target.kind === 'reply'
        ? await deps.replyMessage(
          parsed.larkAppId,
          parsed.target.messageId,
          parsed.content,
          parsed.msgType,
          parsed.target.replyInThread,
          parsed.providerUuid,
          hookContext,
          outboundOptions,
        )
        : await (async () => {
            const updateTarget = parsed.target;
            if (updateTarget.kind !== 'update') {
              throw new Error('durable Lark update target changed during delivery');
            }
            if (!deps.updateMessage) throw new Error('durable Lark update transport is unavailable');
            const updated = await deps.updateMessage(
              parsed.larkAppId,
              updateTarget.messageId,
              parsed.content,
            );
            if (updated === false) throw new Error('durable Lark update transport did not confirm the patch');
            return updateTarget.messageId;
          })();
    return {
      kind: 'delivered',
      receipt: {
        provider: 'lark',
        providerMessageId,
        providerUuid: parsed.providerUuid,
        operation: parsed.target.kind,
        targetId: parsed.target.kind === 'send' ? parsed.target.chatId : parsed.target.messageId,
      },
    };
  } catch (error) {
    const detail = describeSendFailure(error);
    if (error instanceof TopicSendError && error.code === 'TOPIC_SEND_CHECK_FAILED') {
      return safeRetry(detail, 'no_side_effect');
    }
    const refusal = classifyDeterministicLarkOutboxRefusal(error, parsed.target.kind);
    if (refusal !== undefined) {
      const updateTargetId = parsed.target.kind === 'update' ? parsed.target.messageId : undefined;
      const fallback = updateTargetId !== undefined
        && (refusal.reason === 'message_withdrawn' || refusal.reason === 'message_update_expired')
        ? parsed.terminalUpdateFallback
        : undefined;
      if (fallback && updateTargetId !== undefined) {
        try {
          const providerMessageId = fallback.target.kind === 'send'
            ? await deps.sendMessage(
              parsed.larkAppId,
              fallback.target.chatId,
              parsed.content,
              parsed.msgType,
              fallback.providerUuid,
              hookContext,
              { suppressHook: true },
            )
            : await deps.replyMessage(
              parsed.larkAppId,
              fallback.target.messageId,
              parsed.content,
              parsed.msgType,
              fallback.target.replyInThread,
              fallback.providerUuid,
              hookContext,
              { suppressHook: true },
            );
          return {
            kind: 'delivered',
            receipt: {
              provider: 'lark',
              providerMessageId,
              providerUuid: fallback.providerUuid,
              operation: fallback.target.kind,
              targetId: fallback.target.kind === 'send'
                ? fallback.target.chatId
                : fallback.target.messageId,
              disposition: 'fallback',
              reason: refusal.reason,
              replacedTargetId: updateTargetId,
            },
          };
        } catch (fallbackError) {
          const fallbackDetail = describeSendFailure(fallbackError);
          if (fallbackError instanceof TopicSendError
              && fallbackError.code === 'TOPIC_SEND_CHECK_FAILED') {
            return safeRetry(
              `terminal update ${refusal.reason}; fallback unavailable: ${fallbackDetail}`,
              'no_side_effect',
            );
          }
          const fallbackRefusal = classifyDeterministicLarkOutboxRefusal(fallbackError, fallback.target.kind);
          if (fallbackRefusal !== undefined) {
            return {
              kind: 'delivered',
              receipt: {
                provider: 'lark',
                providerUuid: fallback.providerUuid,
                operation: fallback.target.kind,
                targetId: fallback.target.kind === 'send'
                  ? fallback.target.chatId
                  : fallback.target.messageId,
                disposition: 'discarded',
                reason: fallbackRefusal.reason,
                replacedTargetId: updateTargetId,
                ...(fallbackRefusal.larkCode !== undefined ? { larkCode: fallbackRefusal.larkCode } : {}),
              },
            };
          }
          const fallbackClassification = classifyFeishuError(fallbackError);
          if (fallbackClassification?.errorClass === 'retryable') {
            return safeRetry(
              `terminal update ${refusal.reason}; fallback failed: ${fallbackDetail}`,
              'stable_target_idempotency',
            );
          }
          return {
            kind: 'ambiguous',
            error: `terminal update ${refusal.reason}; fallback failed: ${fallbackDetail}`,
          };
        }
      }
      return {
        kind: 'delivered',
        receipt: {
          provider: 'lark',
          ...(parsed.target.kind === 'update' ? { providerMessageId: parsed.target.messageId } : {}),
          providerUuid: parsed.providerUuid,
          operation: parsed.target.kind,
          targetId: parsed.target.kind === 'send' ? parsed.target.chatId : parsed.target.messageId,
          disposition: 'discarded',
          reason: refusal.reason,
          ...(refusal.larkCode !== undefined ? { larkCode: refusal.larkCode } : {}),
        },
      };
    }
    const classification = classifyFeishuError(error);
    if (classification?.errorClass === 'retryable') {
      return safeRetry(detail, 'stable_target_idempotency');
    }
    return { kind: 'ambiguous', error: detail };
  }
}
