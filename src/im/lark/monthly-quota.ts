/**
 * Per-app in-memory tracker for confirmed Feishu/Lark monthly OpenAPI call
 * quota exhaustion (`99991403`).
 *
 * Design invariants:
 * - Explicit evidence only: activates solely on structured Feishu code
 *   `99991403` (both HTTP 429 and HTTP 200 business errors), never on bare
 *   HTTP 429, short-term frequency limits (`99991400` / `230020`), network
 *   errors, permission errors, or hosted-proxy errors.
 * - Per-app isolated: keyed by `larkAppId`; one app's quota refusal never
 *   leaks into another app's status.
 * - Generation-fenced recovery: a request started before a `99991403` refusal
 *   cannot clear the exhaustion state if it later resolves; only a confirmed
 *   outbound API call started after the refusal clears it.
 * - Zero secret or message-body retention: stores and logs only `larkAppId`,
 *   fixed `code=99991403`, timestamps, allowlisted `op`, and numeric HTTP
 *   status.
 */
import { logger } from '../../utils/logger.js';
import {
  LARK_CODE_MONTHLY_QUOTA_EXCEEDED,
  isLarkMonthlyQuotaExceededError,
} from './lark-errors.js';
import {
  sanitizeLarkQuotaOp,
  type LarkMonthlyQuotaHealth,
} from './monthly-quota-health.js';

export {
  LARK_CODE_MONTHLY_QUOTA_EXCEEDED,
  isLarkMonthlyQuotaExceededError,
} from './lark-errors.js';
export {
  isActiveLarkMonthlyQuotaExhausted,
  parseLarkMonthlyQuotaHealth,
  sanitizeLarkQuotaOp,
  type LarkMonthlyQuotaHealth,
} from './monthly-quota-health.js';

interface MonthlyQuotaEntry {
  generation: number;
  state?: LarkMonthlyQuotaHealth;
}

const entries = new Map<string, MonthlyQuotaEntry>();
const listeners = new Map<string, Set<() => void>>();

function getOrCreateEntry(larkAppId: string): MonthlyQuotaEntry {
  let entry = entries.get(larkAppId);
  if (!entry) {
    entry = { generation: 0 };
    entries.set(larkAppId, entry);
  }
  return entry;
}

function notifyListeners(larkAppId: string): void {
  const set = listeners.get(larkAppId);
  if (!set || set.size === 0) return;
  for (const fn of [...set]) {
    try { fn(); } catch { /* observer error must never affect outbound calls */ }
  }
}

function hasHostedProxyErrorHeader(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const headers = (err as { response?: { headers?: unknown }; headers?: unknown }).response?.headers
    ?? (err as { headers?: unknown }).headers;
  if (!headers || typeof headers !== 'object') return false;
  const getter = (headers as { get?: (name: string) => unknown }).get;
  if (typeof getter === 'function') {
    const val = getter.call(headers, 'x-botmux-proxy-error');
    if (typeof val === 'string' && val.trim().length > 0) return true;
  }
  for (const [key, val] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() === 'x-botmux-proxy-error' && typeof val === 'string' && val.trim().length > 0) {
      return true;
    }
  }
  return false;
}

function extractSafeHttpStatus(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const raw = (err as { response?: { status?: unknown }; status?: unknown; httpStatus?: unknown }).response?.status
    ?? (err as { status?: unknown }).status
    ?? (err as { httpStatus?: unknown }).httpStatus;
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 100 && raw <= 599
    ? raw
    : undefined;
}

function safeNow(now?: number): number {
  const value = now ?? Date.now();
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15
    ? value
    : Date.now();
}

/** Snapshot the current generation before starting one outbound Feishu attempt. */
export function beginLarkMonthlyQuotaAttempt(larkAppId: string): number {
  return entries.get(larkAppId)?.generation ?? 0;
}

/** Observe a failed Feishu OpenAPI attempt. Records per-app monthly quota
 *  exhaustion only when `err` carries explicit structured code `99991403` and
 *  did not originate from a hosted proxy error. When `attemptGeneration` is
 *  supplied it must match the generation captured when the attempt started:
 *  an error from a stale in-flight request (whose generation already advanced
 *  via a newer refusal, recovery, or teardown) must not re-pollute a recovered
 *  state. Returns true if `99991403` was confirmed and accepted. */
export function observeLarkMonthlyQuotaError(
  larkAppId: string,
  err: unknown,
  opts?: { op?: string; now?: number; attemptGeneration?: number },
): boolean {
  if (!larkAppId || hasHostedProxyErrorHeader(err) || !isLarkMonthlyQuotaExceededError(err)) {
    return false;
  }
  if (opts?.attemptGeneration !== undefined) {
    const currentGeneration = entries.get(larkAppId)?.generation ?? 0;
    if (currentGeneration !== opts.attemptGeneration) return false;
  }
  const now = safeNow(opts?.now);
  const op = sanitizeLarkQuotaOp(opts?.op);
  const httpStatus = extractSafeHttpStatus(err);
  const entry = getOrCreateEntry(larkAppId);
  const wasExhausted = entry.state !== undefined;
  entry.generation += 1;
  const since = entry.state ? entry.state.since : now;
  const lastRejectedAt = entry.state ? Math.max(entry.state.lastRejectedAt, now) : now;
  entry.state = {
    status: 'exhausted',
    code: LARK_CODE_MONTHLY_QUOTA_EXCEEDED,
    since,
    lastRejectedAt,
    ...(op ? { op } : entry.state?.op ? { op: entry.state.op } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : entry.state?.httpStatus !== undefined ? { httpStatus: entry.state.httpStatus } : {}),
  };
  if (!wasExhausted) {
    const httpPart = httpStatus !== undefined ? ` http=${httpStatus}` : '';
    const opPart = op ? ` op=${op}` : '';
    logger.warn(
      `[lark-quota] ${larkAppId} Feishu/Lark monthly OpenAPI call quota exhausted `
      + `(code=${LARK_CODE_MONTHLY_QUOTA_EXCEEDED}${httpPart}${opPart}); `
      + 'outbound sending is blocked (not a short-term 429 rate limit) until monthly quota resets or tenant plan is upgraded',
    );
    notifyListeners(larkAppId);
  }
  return true;
}

/** Clear an active monthly quota exhaustion state when a real Feishu outbound
 *  call started after the latest refusal succeeds. Returns true when state
 *  transitioned from exhausted back to healthy. */
export function observeLarkMonthlyQuotaSuccess(
  larkAppId: string,
  attemptGeneration: number,
  opts?: { op?: string },
): boolean {
  if (!larkAppId) return false;
  const entry = entries.get(larkAppId);
  if (!entry || !entry.state || entry.generation !== attemptGeneration) return false;
  entry.state = undefined;
  entry.generation += 1;
  const op = sanitizeLarkQuotaOp(opts?.op);
  logger.info(
    `[lark-quota] ${larkAppId} Feishu/Lark monthly OpenAPI call quota recovered${op ? ` (op=${op})` : ''}`,
  );
  notifyListeners(larkAppId);
  return true;
}

/** Read a defensive copy of the current monthly quota exhaustion state, or
 *  `undefined` when healthy. */
export function getLarkMonthlyQuotaHealth(larkAppId: string): LarkMonthlyQuotaHealth | undefined {
  const state = entries.get(larkAppId)?.state;
  return state ? { ...state } : undefined;
}

/** Clear any active monthly quota state for `larkAppId` (e.g. on transport
 *  teardown or daemon shutdown). Returns true if an exhausted state was cleared. */
export function clearLarkMonthlyQuotaHealth(larkAppId: string): boolean {
  if (!larkAppId) return false;
  const entry = entries.get(larkAppId);
  if (!entry || !entry.state) return false;
  entry.state = undefined;
  entry.generation += 1;
  notifyListeners(larkAppId);
  return true;
}

/** Subscribe to `ok <-> exhausted` transitions for one `larkAppId`. */
export function onLarkMonthlyQuotaChange(larkAppId: string, listener: () => void): () => void {
  let set = listeners.get(larkAppId);
  if (!set) {
    set = new Set();
    listeners.set(larkAppId, set);
  }
  set.add(listener);
  return () => {
    const current = listeners.get(larkAppId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) listeners.delete(larkAppId);
  };
}

/** Test isolation: clear all per-app monthly quota state and listeners. */
export function __testOnly_resetLarkMonthlyQuota(): void {
  entries.clear();
  listeners.clear();
}
