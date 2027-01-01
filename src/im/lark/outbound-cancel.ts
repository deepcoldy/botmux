import {
  LARK_CODE_MESSAGE_BEING_SENT,
  LARK_CODE_MESSAGE_INTERNAL_ERROR,
  extractLarkBusinessCode,
} from './lark-errors.js';

export type LarkOutboundCancelReason =
  | 'aborted'
  | 'client_replaced'
  | 'bot_disabled'
  | 'bot_removed'
  | 'bot_api_only'
  | 'bot_identity_changed'
  | 'session_closed';

/**
 * Thrown when an outbound Lark upload or message write is aborted because the
 * caller cancelled, the session closed, the bot was disabled/removed, or the
 * bot's OpenAPI transport/credentials changed before the message left the wire.
 *
 * Non-Axios without a transient business code → `executeWithLarkGate` and
 * `ask-broker` never retry it and never count it toward circuit-breaker trips.
 */
export class LarkOutboundCancelledError extends Error {
  readonly code: LarkOutboundCancelReason;
  constructor(reason: LarkOutboundCancelReason, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'LarkOutboundCancelledError';
    this.code = reason;
  }
}

export function isLarkOutboundCancelledError(err: unknown): err is LarkOutboundCancelledError {
  return err instanceof LarkOutboundCancelledError
    || (!!err && typeof err === 'object' && (err as { name?: unknown }).name === 'LarkOutboundCancelledError');
}

/**
 * Zero-dependency check matching `LarkTransportDisabledError` without importing
 * `bot-registry.ts` or `im/lark/client.ts` (keeps partial `vi.mock` suites safe).
 */
export function isLarkTransportDisabledError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { name?: unknown }).name === 'LarkTransportDisabledError');
}

/**
 * Returns true if an error returned from a Feishu wire message POST/PATCH
 * cannot rule out server-side commit (fail closed):
 *   - business code 2200 (internal error) or 230049 (message is being sent)
 *   - HTTP 5xx, HTTP 408 (timeout), or missing HTTP response (socket drop/timeout)
 *   - non-object or unclassified throws
 *
 * Returns false only for explicit provider rejections that prove no message was
 * created/patched on this attempt:
 *   - HTTP 4xx (except 408), including 400 (230050 invisible, 230011 withdrawn,
 *     230002 bad target, etc.), 401/403, 404, and 429 gateway frequency limit
 *   - 2xx-body business error (`res.code !== 0`) with a deterministic code other
 *     than 2200 / 230049.
 */
export function wireRejectionMayHaveCommitted(err: unknown): boolean {
  if (!err || typeof err !== 'object') return true;
  // A read-only HTTP GET (e.g. topic availability or invisible-root fallback
  // lookup) can never create or patch a message on Feishu, even if it fails
  // with HTTP 5xx or a network timeout.
  const method = (err as { config?: { method?: unknown } }).config?.method;
  if (typeof method === 'string' && method.toUpperCase() === 'GET') {
    return false;
  }
  const code = extractLarkBusinessCode(err);
  if (code === LARK_CODE_MESSAGE_INTERNAL_ERROR || code === LARK_CODE_MESSAGE_BEING_SENT) {
    return true;
  }
  const e = err as { response?: { status?: number }; status?: number };
  const status = e.response?.status ?? e.status;
  if (typeof status === 'number' && status >= 400 && status <= 499 && status !== 408) {
    return false;
  }
  if (code !== undefined && status === undefined) {
    return false;
  }
  return true;
}
