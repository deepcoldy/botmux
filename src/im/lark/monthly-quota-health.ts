import { LARK_CODE_MONTHLY_QUOTA_EXCEEDED } from './lark-errors.js';
import type { LarkConnectionHealth } from './transport/connection-health.js';

/** Browser-safe operational snapshot for confirmed Feishu/Lark monthly OpenAPI
 *  call quota exhaustion (`99991403`). Never holds credentials, headers, or
 *  message content. */
export interface LarkMonthlyQuotaHealth {
  status: 'exhausted';
  code: typeof LARK_CODE_MONTHLY_QUOTA_EXCEEDED;
  /** Unix ms when the current exhaustion episode was first observed. */
  since: number;
  /** Unix ms of the most recent confirmed `99991403` refusal in this episode. */
  lastRejectedAt: number;
  /** Safe fixed operation label (e.g. `sendMessage`), never message text. */
  op?: string;
  /** HTTP status observed on the most recent refusal when available (e.g. 429). */
  httpStatus?: number;
}

const SAFE_OP_RE = /^[A-Za-z0-9._-]{1,40}$/;

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
}

function isHttpStatus(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 100 && value <= 599;
}

export function sanitizeLarkQuotaOp(value: unknown): string | undefined {
  return typeof value === 'string' && SAFE_OP_RE.test(value) ? value : undefined;
}

/** Validate an untrusted descriptor/API value into a clean allowlisted snapshot.
 *  Invalid, incomplete, or unknown-code shapes return `undefined`. */
export function parseLarkMonthlyQuotaHealth(value: unknown): LarkMonthlyQuotaHealth | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Partial<LarkMonthlyQuotaHealth>;
  if (raw.status !== 'exhausted' || raw.code !== LARK_CODE_MONTHLY_QUOTA_EXCEEDED) return undefined;
  if (!isTimestamp(raw.since) || !isTimestamp(raw.lastRejectedAt)) return undefined;
  if (raw.lastRejectedAt < raw.since) return undefined;
  const op = sanitizeLarkQuotaOp(raw.op);
  const httpStatus = isHttpStatus(raw.httpStatus) ? raw.httpStatus : undefined;
  return {
    status: 'exhausted',
    code: LARK_CODE_MONTHLY_QUOTA_EXCEEDED,
    since: raw.since,
    lastRejectedAt: raw.lastRejectedAt,
    ...(op ? { op } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
  };
}

/** Monthly quota exhaustion is surfaced only while the bot's Feishu long
 *  connection is `connected` (inbound alive, outbound blocked by `99991403`).
 *  Disconnected, reconnecting, failed, API-only (`null`), or unknown states
 *  show only their transport state so stale quota hints never mask outages. */
export function isActiveLarkMonthlyQuotaExhausted(
  connection: LarkConnectionHealth | null | undefined,
  quota: LarkMonthlyQuotaHealth | undefined,
): quota is LarkMonthlyQuotaHealth {
  return connection?.state === 'connected'
    && quota?.status === 'exhausted'
    && quota.code === LARK_CODE_MONTHLY_QUOTA_EXCEEDED;
}
