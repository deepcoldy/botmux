import { createHash } from 'node:crypto';
import type { Locale } from '../../i18n/index.js';
import { neutralizeLarkAtTags } from '../../services/send-policy.js';
import { truncateUtf16WellFormed } from '../../utils/unicode.js';
import { getLarkGatePriorAttemptErrors } from './api-gate.js';
import { isLarkContentAuditError } from './content-audit.js';
import {
  extractLarkBusinessCode,
  isInvalidUserResourceLarkError,
  LARK_CODE_CARD_CONTENT_REJECTED,
  LARK_CODE_CHAT_RATE_LIMITED,
  LARK_CODE_FREQUENCY_LIMITED,
  LARK_CODE_MESSAGE_CONTENT_TOO_LONG,
} from './lark-errors.js';
import { LocalAddressOutboundError } from './local-address-policy.js';

/**
 * Conservative wire-JSON cap for Feishu `msg_type: 'text'` fallback payloads.
 * Feishu's IM API documents a 150 KB cap for text message content; keeping
 * fallback payloads well under 100 KB leaves room for escaping and optional
 * content-audit redaction notes while carrying far more prose than a 30 KB card.
 */
export const LARK_CARD_TEXT_FALLBACK_MAX_JSON_BYTES = 100_000;

const TRUSTED_OPEN_ID_RE = /^ou_[A-Za-z0-9_-]{8,128}$/;

const uncertainPriorCardAttemptErrors = new WeakSet<object>();

/**
 * Mark an error thrown out of an internal card-retry loop (such as
 * `updateTurnReplyCard`) when an earlier attempt in that same loop failed with
 * an uncertain commit outcome (timeout, socket drop, HTTP 5xx, etc.).
 */
export function markErrorWithPriorUncertainCardAttempt(error: unknown): void {
  if (error && typeof error === 'object') {
    uncertainPriorCardAttemptErrors.add(error);
  }
}

/**
 * Whether `error` was preceded by an earlier retry attempt whose server-side
 * commit status is unknown (either inside `executeWithLarkGate` or inside an
 * internal card-retry loop like `updateTurnReplyCard`).
 */
export function hasPriorUncertainCardAttempt(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if (uncertainPriorCardAttemptErrors.has(error)) return true;
  return getLarkGatePriorAttemptErrors(error).length > 0;
}

function extractHttpStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const e = error as { response?: { status?: unknown }; status?: unknown };
  const raw = e.response?.status ?? e.status;
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
}

function isDisallowedCardRefusalHttpStatus(status: number | undefined): boolean {
  if (status === undefined) return false;
  return status >= 500 || status === 429 || status === 408 || status === 401 || status === 403;
}

function isNetworkFailureWithoutHttpResponse(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if (extractHttpStatus(error) !== undefined) return false;
  const e = error as { isAxiosError?: unknown; name?: unknown };
  return e.isAxiosError === true || e.name === 'AxiosError';
}

function isNonCardRefusalErrorType(error: unknown): boolean {
  if (error instanceof LocalAddressOutboundError) return true;
  if (isLarkContentAuditError(error)) return true;
  if (error && typeof error === 'object') {
    const name = (error as { name?: unknown }).name;
    if (name === 'MessageWithdrawnError' || name === 'MessageUpdateExpiredError'
      || name === 'ReplyCardWithdrawnError' || name === 'TopicSendError') {
      return true;
    }
  }
  return false;
}

/**
 * Whether a card delivery error is a definitive, side-effect-free Lark card
 * content refusal (`230099`) eligible for in-place plain-text fallback.
 *
 * Strictly excludes:
 * - Timeouts, network errors, HTTP 5xx, `2200` internal errors (commit unknown)
 * - Rate limits (`429`, `230020`, `230049`, `99991400`, `99991661-99991663`)
 * - Permission / scope / availability / chat errors (`401`, `403`, `99991672`,
 *   `99991679`, `230002`, `230011`, `230013`, `230018`, `230019`, `232009`)
 * - Content audit / DLP (`230028`, `11312`, `11248`, `18054`)
 * - Over-length refusals (`230025`) and local-address policy rejections
 * - Any error preceded by an earlier retryable attempt in the same Lark gate
 *   call (which may already have committed server-side).
 */
export function isLarkCardContentRejectionForTextFallback(error: unknown): boolean {
  if (isNonCardRefusalErrorType(error)) return false;
  if (hasPriorUncertainCardAttempt(error)) return false;
  if (isDisallowedCardRefusalHttpStatus(extractHttpStatus(error))) return false;
  if (isNetworkFailureWithoutHttpResponse(error)) return false;
  return extractLarkBusinessCode(error) === LARK_CODE_CARD_CONTENT_REJECTED;
}

/**
 * Whether a unified reply-card transport error is a deterministic card-content
 * refusal (`230099` or `230025`) with no prior uncertain attempt and no
 * non-deterministic HTTP status (5xx / 429 / 408 / 401 / 403 / network drop),
 * so the reply-card retry loop should fail fast instead of resending the same
 * rejected card three times.
 */
export function isNonRetryableReplyCardContentError(error: unknown): boolean {
  if (isNonCardRefusalErrorType(error)) return false;
  if (hasPriorUncertainCardAttempt(error)) return false;
  if (isDisallowedCardRefusalHttpStatus(extractHttpStatus(error))) return false;
  if (isNetworkFailureWithoutHttpResponse(error)) return false;
  const code = extractLarkBusinessCode(error);
  return code === LARK_CODE_CARD_CONTENT_REJECTED || code === LARK_CODE_MESSAGE_CONTENT_TOO_LONG;
}

/**
 * Whether an error is a deterministic, side-effect-free invalid-user-resource
 * refusal (`100290` / `99992361`) safe to retry once without `@` mentions.
 */
export function isDefiniteInvalidUserResourceError(error: unknown): boolean {
  if (isNonCardRefusalErrorType(error)) return false;
  if (hasPriorUncertainCardAttempt(error)) return false;
  if (isDisallowedCardRefusalHttpStatus(extractHttpStatus(error))) return false;
  if (isNetworkFailureWithoutHttpResponse(error)) return false;
  return isInvalidUserResourceLarkError(error);
}

function isDefinitePreCommitThrottle(error: unknown): boolean {
  if (hasPriorUncertainCardAttempt(error)) return false;
  const status = extractHttpStatus(error);
  if (status !== undefined && (status >= 500 || status === 408)) return false;
  if (isNetworkFailureWithoutHttpResponse(error)) return false;
  if (status === 429) return true;
  const code = extractLarkBusinessCode(error);
  if (code === LARK_CODE_CHAT_RATE_LIMITED || code === LARK_CODE_FREQUENCY_LIMITED) return true;
  if (error && typeof error === 'object') {
    const e = error as { name?: unknown };
    if (e.name === 'LarkCircuitOpenError') return true;
  }
  return false;
}

/**
 * Whether a failed interactive card attempt may already have committed on
 * Feishu (timeouts, socket drops, HTTP 5xx / 408 even when carrying a business
 * code like `230099`, `2200` internal errors, `230049` in-flight sends, or any
 * error preceded by an uncertain attempt). Once observed on a delivery retry
 * chain, a subsequent `230099` must not switch to a different plain-text
 * fallback UUID and risk duplicating an already-committed card.
 *
 * Definite pre-commit rejections (`429` / `230020` / `99991400` / circuit open
 * with no prior uncertain attempts, deterministic `230099` / `230025`, the
 * expired-edit-window `230031`, content-audit, local-address policy,
 * withdrawn/topic guards) return `false`.
 */
export function cardAttemptFailureMayHaveCommitted(error: unknown): boolean {
  if (hasPriorUncertainCardAttempt(error)) return true;
  const status = extractHttpStatus(error);
  if (status !== undefined && (status >= 500 || status === 408)) return true;
  if (isNetworkFailureWithoutHttpResponse(error)) return true;
  if (isNonCardRefusalErrorType(error)) return false;
  if (isLarkCardContentRejectionForTextFallback(error)) return false;
  if (isNonRetryableReplyCardContentError(error)) return false;
  if (isDefinitePreCommitThrottle(error)) return false;
  return true;
}

/**
 * Derive a stable, Feishu-compliant (<= 50 URL-safe chars) idempotency UUID
 * for a plain-text fallback derived from the card's primary provider UUID.
 * Distinct from the card UUID (`bf_`/`brc_`/`ca_`) and error-notice UUID
 * (`ab_`) so retries after a lost ACK dedupe to one text message without
 * colliding with card-attempt memo entries.
 */
export function deriveCardTextFallbackUuid(
  primaryUuid: string,
  variant: 'text' | 'mentionless' = 'text',
): string {
  const prefix = variant === 'mentionless' ? 'cm_' : 'cf_';
  const domain = variant === 'mentionless'
    ? 'botmux.lark.card-text-fallback-mentionless.v1'
    : 'botmux.lark.card-text-fallback.v1';
  const digest = createHash('sha256')
    .update(`${domain}\0${primaryUuid}`, 'utf8')
    .digest('hex')
    .slice(0, 46);
  return `${prefix}${digest}`;
}

export interface CardRejectedPlainTextInput {
  /** User-visible assistant answer text (before image-key upload substitution). */
  assistantText: string;
  /** Optional contextual local-turn header and quoted user prompt. */
  localTurn?: { title: string; userText?: string };
  /** Optional restored-turn notice prepended to the body. */
  restoredNotice?: string;
  /** Optional structured turn-failure error line. */
  turnErrorLine?: string;
  /** True when the full answer was already delivered as a `reply.md` attachment. */
  overflowAttachmentDelivered?: boolean;
  /** Chat type: mentions are only emitted in group chats, never in p2p DMs. */
  chatType?: 'group' | 'p2p';
  /** Host-authorized recipient open_ids (never extracted from model prose). */
  trustedMentionOpenIds?: readonly (string | undefined)[];
  /** Omit all mentions (e.g. when the card rejection reported an invalid user resource). */
  omitMentions?: boolean;
  locale?: Locale;
  /** Wire JSON byte limit for `JSON.stringify({ text })`. */
  maxJsonBytes?: number;
}

export interface CardRejectedPlainTextResult {
  text: string;
  mentionsIncluded: readonly string[];
  truncated: boolean;
}

function textPayloadJsonBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify({ text }), 'utf8');
}

function truncateTextToJsonBudget(
  prefix: string,
  body: string,
  suffix: string,
  maxJsonBytes: number,
): { text: string; truncated: boolean } {
  const full = `${prefix}${body}`;
  if (textPayloadJsonBytes(full) <= maxJsonBytes) {
    return { text: full, truncated: false };
  }
  const baseWithSuffix = `${prefix}${suffix}`;
  if (textPayloadJsonBytes(baseWithSuffix) > maxJsonBytes) {
    // Extremely tight budget: fall back to a bounded slice without prefix/suffix overflow.
    let lo = 0;
    let hi = full.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const candidate = truncateUtf16WellFormed(full, mid);
      if (textPayloadJsonBytes(candidate) <= maxJsonBytes) lo = mid;
      else hi = mid - 1;
    }
    return { text: truncateUtf16WellFormed(full, lo), truncated: true };
  }
  let lo = 0;
  let hi = body.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = `${prefix}${truncateUtf16WellFormed(body, mid)}${suffix}`;
    if (textPayloadJsonBytes(candidate) <= maxJsonBytes) lo = mid;
    else hi = mid - 1;
  }
  const clipped = truncateUtf16WellFormed(body, lo).trimEnd();
  return { text: `${prefix}${clipped}${suffix}`, truncated: true };
}

function quoteLines(text: string): string {
  return text.split(/\r?\n/).map(line => `> ${line}`).join('\n');
}

/**
 * Build a safe plain-text message body for a final answer whose interactive
 * card Lark deterministically rejected (`230099`).
 *
 * Security & privacy invariants:
 * - Every model-authored `<at ...>` / `</at>` tag is neutralized via
 *   {@link neutralizeLarkAtTags} so prose can never trigger `@all` or unintended
 *   user/bot mentions in Feishu `msg_type: 'text'`.
 * - Only host-authorized `ou_*` open_ids are emitted as `<at user_id="...">`
 *   prefixes, only in group chats, and omitted entirely when `omitMentions` is
 *   set (e.g. `ErrCode: 100290` invalid user resource).
 * - Never embeds card JSON, callback payloads, session names, or raw provider
 *   errors. Local paths/URLs and content-audit PII continue through the caller's
 *   normal `scopedReply` sanitization and redaction pipeline.
 * - Returns `undefined` if there is no non-whitespace body to deliver.
 */
export function buildCardRejectedPlainTextFallback(
  input: CardRejectedPlainTextInput,
): CardRejectedPlainTextResult | undefined {
  const locale = input.locale ?? 'zh';
  const maxJsonBytes = input.maxJsonBytes ?? LARK_CARD_TEXT_FALLBACK_MAX_JSON_BYTES;

  let body: string;
  if (input.overflowAttachmentDelivered) {
    body = locale === 'en'
      ? 'The full answer is attached as reply.md.'
      : '完整答复较长，已作为本轮的 reply.md 附件发送，请查看附件。';
  } else {
    const parts: string[] = [];
    if (input.turnErrorLine?.trim()) {
      parts.push(neutralizeLarkAtTags(input.turnErrorLine.trim()));
    }
    if (input.localTurn) {
      const header = neutralizeLarkAtTags(input.localTurn.title.trim());
      if (header) parts.push(`[${header}]`);
      if (input.localTurn.userText?.trim()) {
        parts.push(quoteLines(neutralizeLarkAtTags(input.localTurn.userText.trim())));
      }
      if (input.assistantText.trim()) {
        parts.push(neutralizeLarkAtTags(input.assistantText.trim()));
      }
    } else {
      if (input.restoredNotice?.trim()) {
        parts.push(neutralizeLarkAtTags(input.restoredNotice.trim()));
      }
      if (input.assistantText.trim()) {
        parts.push(neutralizeLarkAtTags(input.assistantText.trim()));
      }
    }
    body = parts.join('\n\n').trim();
  }

  if (!body) return undefined;

  const mentionsIncluded: string[] = [];
  if (input.chatType !== 'p2p' && !input.omitMentions && input.trustedMentionOpenIds?.length) {
    const seen = new Set<string>();
    for (const raw of input.trustedMentionOpenIds) {
      if (typeof raw !== 'string') continue;
      const id = raw.trim();
      if (!TRUSTED_OPEN_ID_RE.test(id) || seen.has(id)) continue;
      seen.add(id);
      mentionsIncluded.push(id);
    }
  }

  const mentionPrefix = mentionsIncluded.length > 0
    ? `${mentionsIncluded.map(id => `<at user_id="${id}"></at>`).join(' ')} `
    : '';
  const truncationSuffix = locale === 'en'
    ? '\n\n… (truncated due to length; open the web terminal for the full answer)'
    : '\n\n…（内容较长已截断，完整内容请查看 Web 终端）';

  const { text, truncated } = truncateTextToJsonBudget(mentionPrefix, body, truncationSuffix, maxJsonBytes);
  if (!text.trim()) return undefined;
  return { text, mentionsIncluded, truncated };
}
