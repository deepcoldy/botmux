/**
 * Opt-in partial-read recovery helpers for read-only Feishu/Lark topic and chat
 * history pagination (`botmux history`, `/summary`, `/quote`).
 *
 * Design invariants:
 * - Opt-in only: callers that require a complete container snapshot (e.g.
 *   oncall handoff, group-context progress counting, trace audits) do NOT pass
 *   `partialRecovery` and keep their existing fail-closed behavior unchanged.
 * - Page 1 failures, zero retained messages, auth/permission/scope/boundary
 *   rejections, and explicit caller cancellation NEVER degrade to partial data.
 * - An incomplete error chain cannot rule out a nested rejection and must
 *   never be treated as a transient failure.
 * - Recoverable later-page failures (transient network/timeout/5xx/429/known
 *   transient Lark codes) preserve already-fetched authorized messages, record
 *   an explicit structured gap, and stay uncached so callers can retry later.
 */
import {
  extractLarkBusinessCode,
  LARK_CODE_CHAT_RATE_LIMITED,
  LARK_CODE_FREQUENCY_LIMITED,
  LARK_CODE_MESSAGE_BEING_SENT,
  LARK_CODE_MESSAGE_INTERNAL_ERROR,
} from './lark-errors.js';
import { LarkCallTimeoutError } from './lark-get.js';

const MAX_CHAIN_NODES = 16;

function collectErrorChain(err: unknown): { nodes: Set<unknown>; truncated: boolean } {
  // Set iteration visits newly added nodes in insertion order. Deduplicate
  // before checking the limit so cycles and shared causes do not spend it.
  const nodes = new Set<unknown>();
  function enqueue(node: unknown): boolean {
    if (node === undefined || node === null || nodes.has(node)) return true;
    if (nodes.size >= MAX_CHAIN_NODES) return false;
    nodes.add(node);
    return true;
  }

  enqueue(err);
  for (const node of nodes) {
    if (typeof node !== 'object') continue;
    const record = node as { cause?: unknown; errors?: unknown };
    if (!enqueue(record.cause)) return { nodes, truncated: true };
    if (Array.isArray(record.errors)) {
      for (const sub of record.errors) {
        if (!enqueue(sub)) return { nodes, truncated: true };
      }
    }
  }
  return { nodes, truncated: false };
}

function extractSingleErrorShape(err: unknown): {
  larkCode?: number;
  httpStatus?: number;
  message: string;
  texts: string[];
} {
  const e = err as {
    message?: unknown;
    response?: { status?: unknown; data?: { code?: unknown; msg?: unknown; message?: unknown; error?: unknown } };
    status?: unknown;
    httpStatus?: unknown;
    larkCode?: unknown;
  } | null | undefined;
  const message = typeof e?.message === 'string' ? e.message : String(err ?? '');
  const texts: string[] = [message];
  const data = e?.response?.data as
    | string
    | { code?: unknown; msg?: unknown; message?: unknown; error?: unknown }
    | undefined;
  if (typeof data === 'string' && data) {
    texts.push(data);
  } else if (data && typeof data === 'object') {
    if (typeof data.msg === 'string' && data.msg) texts.push(data.msg);
    if (typeof data.message === 'string' && data.message) texts.push(data.message);
    if (typeof data.error === 'string' && data.error) texts.push(data.error);
  }
  let larkCode = extractLarkBusinessCode(err);
  if (larkCode === undefined && typeof e?.larkCode === 'number') {
    larkCode = e.larkCode;
  }
  const rawStatus = e?.response?.status ?? e?.status ?? e?.httpStatus;
  const httpStatus = typeof rawStatus === 'number' ? rawStatus : undefined;
  return { larkCode, httpStatus, message, texts };
}

function extractReadErrorShape(err: unknown): {
  larkCode?: number;
  httpStatus?: number;
  message: string;
} {
  let larkCode: number | undefined;
  let httpStatus: number | undefined;
  let message = '';
  for (const node of collectErrorChain(err).nodes) {
    const shape = extractSingleErrorShape(node);
    if (!message && shape.message) message = shape.message;
    if (larkCode === undefined && shape.larkCode !== undefined) larkCode = shape.larkCode;
    if (httpStatus === undefined && shape.httpStatus !== undefined) httpStatus = shape.httpStatus;
  }
  return { larkCode, httpStatus, message };
}

export interface MessageListPartialGap {
  readonly partial: true;
  /** 1-indexed page number whose request failed. */
  readonly failedPage: number;
  /** Number of upstream pages already fetched successfully before failure. */
  readonly pagesFetched: number;
  /** Number of messages retained from the successful pages. */
  readonly retainedCount: number;
  /** Sanitized single-line failure reason (safe for prompts/JSON/receipts). */
  readonly reason: string;
  /** Structured Lark business code when present. */
  readonly errorCode?: number;
  /** HTTP status code when present. */
  readonly httpStatus?: number;
  /** Always true for recoverable later-page gaps; callers can retry later. */
  readonly retryable: true;
}

export interface MessageListPartialRecovery {
  readonly gap: MessageListPartialGap | undefined;
  readonly error: unknown;
  recordGap(gap: MessageListPartialGap, error: unknown): void;
  updateRetainedCount(retainedCount: number): void;
  reset(): void;
}

export interface RecoverableMessageListOptions {
  /** Opt-in collector: when supplied, recoverable later-page read failures
   *  retain already-fetched pages and record the gap here instead of throwing. */
  partialRecovery?: MessageListPartialRecovery;
  /** Optional bounded timeout (ms) for best-effort root -> thread_id lookup
   *  before falling back to chat-container filtering. */
  rootResolveTimeoutMs?: number;
}

/** Lark business codes known to be transient upstream read errors. Any other
 *  numeric business code (auth, scope, membership, invalid param, monthly
 *  quota, unknown rejection) fails closed. */
const TRANSIENT_READ_LARK_CODES: ReadonlySet<number> = new Set([
  LARK_CODE_MESSAGE_INTERNAL_ERROR, // 2200
  LARK_CODE_CHAT_RATE_LIMITED, // 230020
  LARK_CODE_MESSAGE_BEING_SENT, // 230049
  LARK_CODE_FREQUENCY_LIMITED, // 99991400
  99991401, // system busy
  99991500, // internal server error
  99991661, // frequency limit
  99991662, // frequency limit
  99991665, // temporary app_ticket failure
]);

/** Legacy Feishu gateway may wrap these specific frequency-control / retryable
 *  message codes in HTTP 400 (see `api-gate.ts`). Any other HTTP 4xx (including
 *  HTTP 401/403/404 with any business code, or HTTP 400 with other codes) MUST
 *  fail closed. */
const LEGACY_HTTP_400_TRANSIENT_LARK_CODES: ReadonlySet<number> = new Set([
  LARK_CODE_FREQUENCY_LIMITED, // 99991400
  LARK_CODE_CHAT_RATE_LIMITED, // 230020
  LARK_CODE_MESSAGE_BEING_SENT, // 230049
]);

/** Node / undici / axios transient transport/timeout error codes. */
const TRANSIENT_TRANSPORT_CODES: ReadonlySet<string> = new Set([
  'ETIMEDOUT',
  'ECONNABORTED',
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EPROTO',
  'ERR_SOCKET_CLOSED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

/** Denial / auth / scope / permission / boundary / quota / cancellation text
 *  signals (including HTTP 401/403/404) that ALWAYS fail closed on every node
 *  in the error chain, even if a transient Lark code is also present. */
const NON_RECOVERABLE_POLICY_RE =
  /(?<![a-z0-9])(unauthorized|forbidden|access[-_ ]?denied|permission(?:[-_ ]?denied)?|no[-_ ]?scope|missing[-_ ]?scope|not in chat|not a member|disbanded|different chat|different thread|cross[-_ ]?chat|cross[-_ ]?app|cross[-_ ]?topic|boundary|policy|context sharing|quota|invalid(?:[-_ ]?token|[-_ ]?param)?|token[-_ ]?expired|expired[-_ ]?token|malformed|protected|redacted|revoked|cancelled|canceled|aborted)(?![a-z0-9])|(?<![a-z0-9_-])(?:401|403|404)(?![a-z0-9_-])|权限|鉴权|未授权|拒绝|策略|跨群|跨应用|跨话题|不在群|额度|配额/i;

const NON_RECOVERABLE_HTTP_400_TEXT_RE = /(?<![a-z0-9_-])400(?![a-z0-9_-])/;

const TRANSIENT_MESSAGE_RE =
  /(?<![a-z0-9])(timeout|timed out|rate[-_ ]?limit|too many requests|temporar\w*|unavailable|service error|bad gateway|gateway timeout|busy|overloaded|socket hang up|network|fetch failed|connection reset|econnreset|etimedout|econnaborted)(?![a-z0-9])|(?<![a-z0-9_-])(?:408|429|500|502|503|504)(?![a-z0-9_-])|超时|限流|暂时不可用|服务繁忙|网络/i;

export function createMessageListPartialRecovery(): MessageListPartialRecovery {
  let gap: MessageListPartialGap | undefined;
  let error: unknown;
  return {
    get gap() { return gap; },
    get error() { return error; },
    recordGap(nextGap: MessageListPartialGap, cause: unknown) {
      gap = nextGap;
      error = cause;
    },
    updateRetainedCount(retainedCount: number) {
      if (!gap) return;
      gap = { ...gap, retainedCount: Math.max(0, Math.floor(retainedCount)) };
    },
    reset() {
      gap = undefined;
      error = undefined;
    },
  };
}

function makeAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' && reason.trim() ? reason : 'Operation aborted');
  err.name = 'AbortError';
  return err;
}

/** True when the error represents explicit caller cancellation (never a
 *  recoverable partial read). Distinct from per-request timeout errors. */
export function isAbortCancellationError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!err || typeof err !== 'object') return false;

  // Iterative, de-duplicated cause walk: mutual `cause` cycles must not recurse
  // into a RangeError and mask the original failure classification.
  const seen = new Set<unknown>();
  const queue: unknown[] = [err];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);
    if (current instanceof LarkCallTimeoutError) continue;

    const record = current as { name?: unknown; code?: unknown; cause?: unknown };
    if (record.name === 'AbortError' || record.name === 'CanceledError') return true;
    if (record.code === 'ERR_CANCELED' || record.code === 'ABORT_ERR') return true;
    if (record.cause && typeof record.cause === 'object') queue.push(record.cause);
  }
  return false;
}

/** Strict fail-closed classifier for whether a failure on page >= 2 may retain
 *  already-fetched pages and emit an explicit retryable gap. Walks `err.cause`
 *  so any wrapped auth/scope/permission/quota/transport-disabled error fails
 *  closed even if the outer wrapper message mentions transient wording. */
export function isRecoverableLaterPageError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;

  const { nodes, truncated } = collectErrorChain(err);
  if (truncated) return false;
  let hasTransientSignal = false;

  for (const node of nodes) {
    if (isAbortCancellationError(node)) return false;
    if (node && typeof node === 'object' && (node as { name?: unknown }).name === 'LarkTransportDisabledError') {
      return false;
    }

    const shape = extractSingleErrorShape(node);
    // 1. Check denial/auth/scope/permission/401/403/404 text signals FIRST on
    //    every text field of every node in the chain — never bypassed by any
    //    co-occurring transient business code.
    if (shape.texts.some(text => NON_RECOVERABLE_POLICY_RE.test(text))) return false;

    const isLegacyHttp400FreqLimit = shape.httpStatus === 400
      && shape.larkCode !== undefined
      && LEGACY_HTTP_400_TRANSIENT_LARK_CODES.has(shape.larkCode);
    const isHttp200TransientBizCode = shape.httpStatus === 200
      && shape.larkCode !== undefined
      && TRANSIENT_READ_LARK_CODES.has(shape.larkCode);

    // 2. Check HTTP status BEFORE accepting a business code: 401/403/404 (and
    //    any 400 outside the narrow legacy frequency-control allowlist) always
    //    fail closed even when paired with a transient business code.
    if (shape.httpStatus !== undefined) {
      if (!(
        shape.httpStatus === 408
        || shape.httpStatus === 429
        || shape.httpStatus >= 500
        || isLegacyHttp400FreqLimit
        || isHttp200TransientBizCode
      )) {
        return false;
      }
      if (shape.httpStatus === 408 || shape.httpStatus === 429 || shape.httpStatus >= 500) {
        hasTransientSignal = true;
      }
    }
    if (!isLegacyHttp400FreqLimit && shape.texts.some(text => NON_RECOVERABLE_HTTP_400_TEXT_RE.test(text))) {
      return false;
    }

    // 3. Check Lark business code (without short-circuiting remaining checks on
    //    this node or lower cause layers).
    if (shape.larkCode !== undefined) {
      if (!TRANSIENT_READ_LARK_CODES.has(shape.larkCode)) return false;
      hasTransientSignal = true;
    }

    if (node instanceof LarkCallTimeoutError) hasTransientSignal = true;
    if (node && typeof node === 'object' && (node as { name?: unknown }).name === 'TimeoutError') {
      hasTransientSignal = true;
    }
    if (node && typeof node === 'object') {
      const rawCode = (node as { code?: unknown }).code;
      if (typeof rawCode === 'string' && TRANSIENT_TRANSPORT_CODES.has(rawCode.trim())) {
        hasTransientSignal = true;
      }
    }
    if (shape.texts.some(text => TRANSIENT_MESSAGE_RE.test(text))) hasTransientSignal = true;
  }

  return hasTransientSignal;
}

export function sanitizePartialGapReason(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  const cleaned = raw.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'upstream page read failed';
  return cleaned.length > 200 ? `${cleaned.slice(0, 199)}…` : cleaned;
}

export function buildMessageListPartialGap(input: {
  failedPage: number;
  pagesFetched: number;
  retainedCount: number;
  error: unknown;
}): MessageListPartialGap {
  const shape = extractReadErrorShape(input.error);
  return {
    partial: true,
    failedPage: input.failedPage,
    pagesFetched: input.pagesFetched,
    retainedCount: Math.max(0, Math.floor(input.retainedCount)),
    reason: sanitizePartialGapReason(input.error),
    ...(shape.larkCode !== undefined ? { errorCode: shape.larkCode } : {}),
    ...(shape.httpStatus !== undefined ? { httpStatus: shape.httpStatus } : {}),
    retryable: true,
  };
}

/** Deduplicate messages by non-empty string `message_id`, preserving first
 *  occurrence order. Items without a string `message_id` are kept intact. */
export function dedupeMessagesById<T>(items: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const id = item && typeof item === 'object' ? (item as { message_id?: unknown }).message_id : undefined;
    if (typeof id === 'string' && id.length > 0) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    out.push(item);
  }
  return out;
}

/**
 * Run an optional read with a bounded timeout and caller cancellation.
 *
 * Uses a manual AbortController + setTimeout (rather than `AbortSignal.timeout`)
 * so timer behavior is deterministic under both real clocks and fake timers,
 * caller cancellation is clearly separated from optional timeout, and the race
 * still settles even if the underlying callback ignores `signal`.
 */
export async function runBoundedOptionalRead<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number | undefined,
  label: string,
  callerSignal?: AbortSignal,
): Promise<T> {
  if (callerSignal?.aborted) {
    throw makeAbortError(callerSignal.reason);
  }
  const hasTimeout = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onCallerAbort: (() => void) | undefined;

  const racePromises: Promise<T>[] = [];
  const abortPromise = new Promise<never>((_, reject) => {
    if (callerSignal) {
      onCallerAbort = () => {
        const err = makeAbortError(callerSignal.reason);
        if (!controller.signal.aborted) controller.abort(err);
        reject(err);
      };
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
    if (hasTimeout) {
      const ms = Math.max(1, Math.floor(timeoutMs));
      timer = setTimeout(() => {
        const err = new LarkCallTimeoutError(label, ms);
        if (!controller.signal.aborted) controller.abort(err);
        reject(err);
      }, ms);
    }
  });
  // Avoid unhandled rejection if `work` settles first.
  abortPromise.catch(() => {});

  const workPromise = Promise.resolve().then(() => work(controller.signal));
  workPromise.catch(() => {});
  racePromises.push(workPromise);
  if (callerSignal || hasTimeout) racePromises.push(abortPromise);

  try {
    return await Promise.race(racePromises);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (callerSignal && onCallerAbort) callerSignal.removeEventListener('abort', onCallerAbort);
  }
}
