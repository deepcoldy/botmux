/**
 * Late inbound recall verification for Feishu/Lark `im.message.receive_v1` redeliveries.
 *
 * Feishu redelivers an unacknowledged WebSocket message event after 15s, 5m, 1h, and 6h.
 * When botmux was offline during the original send and recall, the local dedup store has
 * never seen `message_id` and no `im.message.recalled_v1` event was observed locally.
 * Before waking the bot for a message whose `create_time` is older than the live-delivery
 * window, perform one bounded read-only lookup (`im.v1.message.get`) and skip ONLY when
 * Feishu authoritatively reports the exact message as recalled/deleted (`deleted: true`,
 * `230011`, or `230110`). Any ambiguity, permission error, rate limit, timeout, or network
 * failure fails open so valid delayed messages are never silently dropped.
 */
import {
  LARK_CODE_MESSAGE_DELETED,
  LARK_CODE_MESSAGE_WITHDRAWN,
  structuredLarkCode,
} from './lark-errors.js';
import { LarkCallTimeoutError, type LarkRequestOptions } from './lark-get.js';

/** Only messages older than this threshold pay a recall readback check. */
export const LATE_INBOUND_RECALL_CHECK_AGE_MS = 60_000;
/** Hard upper bound for a single recall readback lookup. */
export const LATE_INBOUND_RECALL_LOOKUP_TIMEOUT_MS = 5_000;
/** Tighter fail-open bound for pre-ACK input-capture checks (well within Feishu's ~3s WS ACK window). */
export const LATE_INBOUND_PRE_ACK_LOOKUP_TIMEOUT_MS = 1_500;

export interface LateInboundRecallCheckInput {
  larkAppId: string;
  messageId: string | undefined;
  chatId?: string;
  createTime: unknown;
  now?: number;
  maxAgeMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  getMessageDetail: (
    larkAppId: string,
    messageId: string,
    options: { userCardContent?: boolean } & LarkRequestOptions,
  ) => Promise<unknown>;
}

export type LateInboundRecallCheckResult =
  | {
      gone: false;
      reason:
        | 'missing_id'
        | 'invalid_create_time'
        | 'fresh'
        | 'aborted'
        | 'present'
        | 'unconfirmed'
        | 'timeout'
        | 'lookup_failed';
      code?: number;
    }
  | {
      gone: true;
      reason: 'readback_deleted' | 'error_withdrawn' | 'error_deleted';
    };

function parseCreateTimeMs(raw: unknown): number | undefined {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? raw : undefined;
  }
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || !/^\d+(?:\.\d+)?$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/** Whether `createTime` is a valid positive timestamp strictly older than `maxAgeMs`. */
export function isLateInboundMessageAge(
  createTime: unknown,
  now: number = Date.now(),
  maxAgeMs: number = LATE_INBOUND_RECALL_CHECK_AGE_MS,
): boolean {
  const createdAtMs = parseCreateTimeMs(createTime);
  if (createdAtMs === undefined) return false;
  return Number.isFinite(now) && Number.isFinite(maxAgeMs) && now - createdAtMs > maxAgeMs;
}

/** Whether a Feishu message payload or readback row already carries an explicit recalled/deleted marker. */
export function isMessagePayloadMarkedDeleted(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false;
  const row = message as { deleted?: unknown; recalled?: unknown; is_recalled?: unknown };
  return row.deleted === true || row.recalled === true || row.is_recalled === true;
}

function selectExactMessageItem(readback: unknown, messageId: string): Record<string, unknown> | undefined {
  if (!readback || typeof readback !== 'object') return undefined;
  const obj = readback as { items?: unknown; message?: unknown };
  if (Array.isArray(obj.items)) {
    const match = obj.items.find(
      (item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === 'object' && (item as { message_id?: unknown }).message_id === messageId,
    );
    return match;
  }
  if (
    obj.message
    && typeof obj.message === 'object'
    && (obj.message as { message_id?: unknown }).message_id === messageId
  ) {
    return obj.message as Record<string, unknown>;
  }
  return undefined;
}

/** Only structured evidence from a single-message lookup can establish a recall. */
export function classifyMessageGoneError(error: unknown): 'error_withdrawn' | 'error_deleted' | undefined {
  if (error instanceof Error && error.name === 'MessageWithdrawnError') {
    return 'error_withdrawn';
  }
  const code = structuredLarkCode(error);
  if (code === LARK_CODE_MESSAGE_WITHDRAWN) return 'error_withdrawn';
  if (code === LARK_CODE_MESSAGE_DELETED) return 'error_deleted';
  if (error && typeof error === 'object') {
    const larkCode = (error as { larkCode?: unknown }).larkCode;
    if (larkCode === LARK_CODE_MESSAGE_WITHDRAWN) return 'error_withdrawn';
    if (larkCode === LARK_CODE_MESSAGE_DELETED) return 'error_deleted';
  }
  return undefined;
}

/**
 * Check whether an admitted late inbound message has already been recalled or deleted.
 * Returns `{ gone: true, ... }` ONLY on authoritative confirmation from Feishu.
 */
export async function checkLateInboundMessageRecalled(
  input: LateInboundRecallCheckInput,
): Promise<LateInboundRecallCheckResult> {
  const messageId = typeof input.messageId === 'string' ? input.messageId.trim() : '';
  if (!messageId) return { gone: false, reason: 'missing_id' };

  const createdAtMs = parseCreateTimeMs(input.createTime);
  if (createdAtMs === undefined) return { gone: false, reason: 'invalid_create_time' };

  const now = input.now ?? Date.now();
  const maxAgeMs = input.maxAgeMs ?? LATE_INBOUND_RECALL_CHECK_AGE_MS;
  if (!Number.isFinite(now) || !Number.isFinite(maxAgeMs) || !(now - createdAtMs > maxAgeMs)) {
    return { gone: false, reason: 'fresh' };
  }

  if (input.signal?.aborted) {
    return { gone: false, reason: 'aborted' };
  }

  const rawTimeoutMs = input.timeoutMs ?? LATE_INBOUND_RECALL_LOOKUP_TIMEOUT_MS;
  const timeoutMs = Number.isFinite(rawTimeoutMs) && rawTimeoutMs > 0
    ? Math.max(1, Math.floor(rawTimeoutMs))
    : LATE_INBOUND_RECALL_LOOKUP_TIMEOUT_MS;

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  const onParentAbort = () => {
    controller.abort(input.signal?.reason);
  };
  input.signal?.addEventListener('abort', onParentAbort, { once: true });

  let readback: unknown;
  try {
    const requestPromise = Promise.resolve().then(() =>
      input.getMessageDetail(input.larkAppId, messageId, {
        userCardContent: false,
        timeoutMs,
        signal: controller.signal,
      }),
    );
    // Avoid unhandled rejection if the timeout/abort wins the race before the underlying promise settles.
    void requestPromise.catch(() => undefined);

    readback = await new Promise<unknown>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        timer = undefined;
        fn();
      };
      const onRaceAbort = () => {
        finish(() => reject(controller.signal.reason ?? new Error('aborted')));
      };
      if (controller.signal.aborted) {
        onRaceAbort();
        return;
      }
      controller.signal.addEventListener('abort', onRaceAbort, { once: true });
      timer = setTimeout(() => {
        timedOut = true;
        const timeoutErr = new LarkCallTimeoutError('late message recall check', timeoutMs);
        controller.abort(timeoutErr);
        finish(() => reject(timeoutErr));
      }, timeoutMs);
      timer.unref?.();
      requestPromise.then(
        value => {
          controller.signal.removeEventListener('abort', onRaceAbort);
          finish(() => resolve(value));
        },
        err => {
          controller.signal.removeEventListener('abort', onRaceAbort);
          finish(() => reject(err));
        },
      );
    });
  } catch (error) {
    if (input.signal?.aborted) {
      return { gone: false, reason: 'aborted' };
    }
    if (timedOut || error instanceof LarkCallTimeoutError) {
      return { gone: false, reason: 'timeout' };
    }
    const goneReason = classifyMessageGoneError(error);
    if (goneReason) return { gone: true, reason: goneReason };
    const code = structuredLarkCode(error);
    return { gone: false, reason: 'lookup_failed', ...(code !== undefined ? { code } : {}) };
  } finally {
    if (timer) clearTimeout(timer);
    input.signal?.removeEventListener('abort', onParentAbort);
  }

  const item = selectExactMessageItem(readback, messageId);
  if (!item) return { gone: false, reason: 'unconfirmed' };

  const expectedChatId = typeof input.chatId === 'string' ? input.chatId.trim() : '';
  const itemChatId = typeof item.chat_id === 'string' ? item.chat_id.trim() : '';
  if (expectedChatId && itemChatId && itemChatId !== expectedChatId) {
    return { gone: false, reason: 'unconfirmed' };
  }

  if (isMessagePayloadMarkedDeleted(item)) {
    return { gone: true, reason: 'readback_deleted' };
  }
  return { gone: false, reason: 'present' };
}
