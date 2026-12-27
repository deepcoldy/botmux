/**
 * Pure per-session circuit breaker and failure-card coalescing policy for
 * repeated upstream provider overload (529/503/capacity) and quota/rate-limit
 * (429) failures (Refs #4816).
 *
 * Design invariants:
 * - Zero I/O, zero timers, zero hidden global state: all transitions are pure
 *   functions of `(state, input, now, opts)` so daemon persistence, worker-pool
 *   failure delivery, and card buttons share one deterministic source of truth.
 * - Strict failure-family scoping: only upstream provider `'overload'` and
 *   `'quota'` failures enter coalescing or trip the breaker. Auth, validation,
 *   user-abort, and local CLI/bridge failures always classify as `null` and
 *   never trip the circuit.
 * - Coalescing without `@`-mention spam: consecutive same-family failures update
 *   the active episode card in place (`suppressMention: true`). If that card
 *   becomes uneditable/withdrawn, the fallback replacement posts a new card
 *   with `suppressMention: true` so the human is never re-pinged in a storm.
 *   Switching families (`overload` <-> `quota`) starts a fresh episode card.
 * - Single-probe half-open admission: once cooldown elapses, exactly ONE
 *   automated trigger is admitted as a half-open probe; concurrent triggers are
 *   blocked (`block_probe_in_flight`) until that probe settles or exceeds
 *   `halfOpenProbeTimeoutMs`.
 * - Fail-closed JSON sanitization: corrupt, truncated, non-finite, or unknown
 *   persisted fields are rejected cleanly across daemon restarts.
 */
import { parseProviderRetryAtMs } from './provider-retry-hint.js';

export const PROVIDER_OVERLOAD_CIRCUIT_SCHEMA_VERSION = 1 as const;

/** Consecutive same-family failures required before tripping the circuit open. */
export const DEFAULT_TRIP_THRESHOLD = 3;
/** Initial cooldown duration on the first circuit trip (60 seconds). */
export const DEFAULT_BASE_COOLDOWN_MS = 60_000;
/** Hard upper bound for exponential backoff and provider `Retry-After` hints (30 minutes). */
export const DEFAULT_MAX_COOLDOWN_MS = 30 * 60_000;
/** Maximum time a single half-open probe may remain in flight before another probe is allowed (5 minutes). */
export const DEFAULT_HALF_OPEN_PROBE_TIMEOUT_MS = 5 * 60_000;
/**
 * Maximum time a card POST may stay pending (decision emitted, receipt not
 * recorded) before its generation is considered dead and a replacement post is
 * allowed. Bounds a forgotten `cancelPendingCardPost`/lost receipt.
 */
export const DEFAULT_CARD_POST_PENDING_TIMEOUT_MS = 2 * 60_000;

export const MAX_ERROR_CODE_CHARS = 128;
export const MAX_TRIGGER_SUMMARY_CHARS = 240;
export const MAX_PAUSE_REASON_CHARS = 200;
export const MAX_ID_CHARS = 128;

const REASON_SCAN_MAX_CHARS = 4_096;
const MAX_RETRY_AFTER_HEADER_CHARS = 512;
/**
 * Upper bound for configured durations (cooldowns / timeouts) so `now + duration`
 * and backoff arithmetic stay strictly within finite safe-integer bounds.
 */
const MAX_SAFE_DURATION_MS = Math.floor(Number.MAX_SAFE_INTEGER / 2);

export type ProviderFailureFamily = 'overload' | 'quota';

export type ProviderCircuitStatus = 'closed' | 'open' | 'half_open';

export type ProviderCircuitResetReason =
  | 'turn_succeeded'
  | 'human_reply'
  | 'manual_retry'
  | 'manual_resume';

export interface ProviderManualPauseState {
  paused: true;
  actorOpenId?: string;
  pausedAt: number;
  reason?: string;
}

/** Serializable per-session circuit breaker & failure-card episode state. */
export interface ProviderOverloadCircuitState {
  version: typeof PROVIDER_OVERLOAD_CIRCUIT_SCHEMA_VERSION;
  status: ProviderCircuitStatus;
  family?: ProviderFailureFamily;
  consecutiveCount: number;
  openCount: number;
  firstFailedAt?: number;
  lastFailedAt?: number;
  lastErrorCode?: string;
  lastTriggerSummary?: string;
  cooldownUntil?: number;
  cardMessageId?: string;
  cardPostedAt?: number;
  /** Remembered across `markEpisodeCardUneditable` so fallback replacements suppress `@`-mentions. */
  episodeCardEverPosted?: boolean;
  /**
   * Monotonic session high-water mark for card generations. Every `post_new`
   * mints `cardGeneration + 1`; the value survives `resetProviderOverloadCircuit`
   * so a receipt from a pre-reset episode can never be re-accepted as generation
   * 1 of a new episode. Async post receipts must echo the generation from the
   * decision they settle so a stale/late receipt from an older family or card
   * cannot register onto the current episode.
   */
  cardGeneration?: number;
  /** Generation of a card POST currently in flight (receipt not yet recorded). */
  pendingCardGeneration?: number;
  /** Epoch ms when the pending card POST was emitted (stale-pending self-heal). */
  pendingCardAt?: number;
  halfOpenProbeInFlight?: boolean;
  halfOpenProbeStartedAt?: number;
  manualPause?: ProviderManualPauseState;
  lastResetReason?: ProviderCircuitResetReason;
  lastResetAt?: number;
}

/**
 * Trusted provenance of a failure, supplied by the caller (which knows which
 * subsystem produced the terminal error). Free-text reason heuristics are not
 * allowed to infer this from keywords: the same generic phrase
 * ("service unavailable", "rate limit exceeded") is used by upstream model
 * providers AND by local auth / IM / plugin services.
 *
 * - `'provider'`: the error is known to come from the upstream model provider.
 * - `'local'`: the error is known to come from a local / IM / auth / bridge
 *   subsystem; free-text scanning is skipped entirely.
 * - omitted: unknown. Structured canonical `errorCode` / numeric `httpStatus`
 *   still classify; generic reason phrases stay conservative (do not classify).
 */
export type ProviderFailureOrigin = 'provider' | 'local';

export interface ProviderFailureClassificationInput {
  errorCode?: string | null;
  reason?: string | null;
  httpStatus?: number | null;
  /** Trusted failure provenance for the free-text fallback (see type docs). */
  origin?: ProviderFailureOrigin | null;
}

export interface ExtractProviderRetryAfterOptions {
  /** Explicit delay in milliseconds. */
  retryAfterMs?: number | null;
  /** Explicit delay in seconds. */
  retryAfterSeconds?: number | null;
  /** Raw HTTP `Retry-After` value (delta-seconds number/string, unit string, or HTTP-date). */
  retryAfter?: string | number | null;
  /** Epoch ms at which the provider indicates availability will resume. */
  providerRetryAtMs?: number | null;
  /** Optional diagnostic/error text to scan for retry hints. */
  reason?: string | null;
  /** Reference clock in epoch ms (defaults to `Date.now()`). */
  now?: number;
  /** Upper clamp in ms (defaults to `DEFAULT_MAX_COOLDOWN_MS`). */
  maxCooldownMs?: number;
}

export interface ProviderOverloadCircuitOptions {
  tripThreshold?: number;
  baseCooldownMs?: number;
  maxCooldownMs?: number;
  halfOpenProbeTimeoutMs?: number;
  cardPostPendingTimeoutMs?: number;
}

export interface ProviderFailureRecordInput extends ProviderFailureClassificationInput {
  retryAfterMs?: number | null;
  retryAfterSeconds?: number | null;
  retryAfter?: string | number | null;
  providerRetryAtMs?: number | null;
  triggerSummary?: string | null;
}

export interface ProviderFailureCardDecision {
  /**
   * - `post_new`: caller should create a new card (a `cardGeneration` is minted).
   * - `update_in_place`: caller should patch `cardMessageId`.
   * - `coalesce_pending`: a card POST for this episode is already in flight and
   *   its id is not yet known; caller must NOT post another card or mention.
   */
  action: 'post_new' | 'update_in_place' | 'coalesce_pending';
  cardMessageId?: string;
  cardGeneration?: number;
  suppressMention: boolean;
  consecutiveCount: number;
  family: ProviderFailureFamily;
  cooldownUntil?: number;
  paused: boolean;
}

export type RecordProviderFailureResult =
  | {
      classified: false;
      state: ProviderOverloadCircuitState;
      family: null;
      newlyTripped: false;
      cardDecision: null;
    }
  | {
      classified: true;
      state: ProviderOverloadCircuitState;
      family: ProviderFailureFamily;
      newlyTripped: boolean;
      cardDecision: ProviderFailureCardDecision;
    };

export type AutomatedTriggerAdmissionDecision =
  | 'allow'
  | 'block_manual_pause'
  | 'block_cooldown'
  | 'block_probe_in_flight'
  | 'allow_half_open_probe';

export interface AutomatedTriggerAdmissionResult {
  decision: AutomatedTriggerAdmissionDecision;
  allowed: boolean;
  retryAfterMs?: number;
  state: ProviderOverloadCircuitState;
}

// ─── Error-Code Classification Tables ────────────────────────────────────────

const QUOTA_ERROR_CODES: ReadonlySet<string> = new Set([
  '429',
  'http_429',
  'rate_limit_error',
  'provider_rate_limited',
  'codex_rate_limited',
  'rate_limit_exceeded',
  'rate_limited',
  'rate_limit',
  'too_many_requests',
  'quota_exhausted',
  'quota_exceeded',
  'quota_limited',
  'insufficient_quota',
  'usage_limit_exceeded',
  'usage_limited',
  'budget_limited',
]);

const OVERLOAD_ERROR_CODES: ReadonlySet<string> = new Set([
  '529',
  '503',
  'http_529',
  'http_503',
  'provider_server_error',
  'provider_overloaded',
  'provider_service_unavailable',
  'provider_capacity_exceeded',
  'overloaded_error',
  'overloaded',
  'server_overloaded',
  'model_overloaded',
  'service_unavailable',
  'capacity_exceeded',
  'capacity_exhausted',
  'codex_capacity_exceeded',
  'codex_upstream_error',
]);

/**
 * Codes that explicitly identify non-provider, local, auth, validation, or
 * user-abort failures. These MUST immediately classify as `null` without
 * falling through to free-text `reason` scanning.
 */
const EXCLUDED_NON_PROVIDER_ERROR_CODES: ReadonlySet<string> = new Set([
  '400',
  '401',
  '403',
  '404',
  '405',
  '407',
  '413',
  '422',
  'http_400',
  'http_401',
  'http_403',
  'http_404',
  'http_413',
  'http_422',
  'cli_exit',
  'invalid_request',
  'bad_request',
  'authentication_failed',
  'permission_denied',
  'unauthorized',
  'forbidden',
  'auth_failed',
  'provider_authentication_failed',
  'provider_permission_denied',
  'provider_invalid_request',
  'provider_image_too_small',
  'provider_cancelled',
  'codex_auth_failed',
  'codex_invalid_request',
  'codex_payload_too_large',
  'codex_output_limit_exceeded',
  'pi_turn_aborted',
  'omp_turn_aborted',
  'rpc_turn_aborted',
  'user_interrupted',
  'cancelled',
  'grok_turn_cancelled',
  'antigravity_conversation_retired',
  'antigravity_turn_superseded',
  'write_input_threw',
  'adopt_write_input_threw',
  'raw_input_write_failed',
  'zmx_recovery_blocked_before_write',
  'terminal_bridge_unavailable',
  // Local botmux internal rate limiters (not upstream model provider quota).
  'bridge_rate_limited',
  'turn_reply_rate_limited',
  'session_tool_rate_limited',
  'wake_turn_rate_limited',
  'webhook_concurrency_limited',
]);

const EXCLUDED_ERROR_CODE_PREFIXES: readonly string[] = [
  'codex_turn_aborted',
  'traex_turn_aborted',
];

const EXCLUDED_HTTP_STATUSES: ReadonlySet<number> = new Set([
  400, 401, 403, 404, 405, 407, 413, 422,
]);

const PROVIDER_QUOTA_CODE_RE =
  /^(?:provider_|codex_|claude_|anthropic_|openai_|gemini_|antigravity_|traex_|grok_)(?:rate_limit(?:ed|_exceeded|_error)?|quota_(?:exhausted|exceeded|limited)|insufficient_quota|usage_limit(?:ed|_exceeded)?|too_many_requests)$/;

const PROVIDER_OVERLOAD_CODE_RE =
  /^(?:provider_|codex_|claude_|anthropic_|openai_|gemini_|antigravity_|traex_|grok_)(?:overloaded(?:_error)?|service_unavailable|capacity_(?:exceeded|exhausted|unavailable)|server_overloaded)$/;

// Explicit numeric status signals in free text are precise on their own.
const REASON_QUOTA_STATUS_RE =
  /(?:^\s*429\b|\b(?:http(?:\s+status)?\s*429|status(?:\s*code)?\s*[:=]?\s*429|api\s+error:\s*429|error\s+429)\b)/i;
const REASON_OVERLOAD_STATUS_RE =
  /(?:^\s*(?:503|529)\b|\b(?:http(?:\s+status)?\s*(?:503|529)|status(?:\s*code)?\s*[:=]?\s*(?:503|529)|api\s+error:\s*(?:503|529)|error\s+(?:503|529))\b)/i;

// Strong phrases that are specific to upstream model-provider capacity /
// billing and rarely appear in local auth / IM / bridge text. These classify
// from reason alone even without an explicit origin.
const REASON_QUOTA_STRONG_RE =
  /\binsufficient[\s_-]?quota\b/i;
const REASON_OVERLOAD_STRONG_RE =
  /\b(?:overloaded(?:_error)?|server_overloaded|no\s+eligible\s+upstream\s+account|at\s+capacity|capacity\s+(?:exceeded|exhausted|unavailable|limit)|high\s+demand)\b/i;

// Generic HTTP reason phrases are shared by local authorization, IM, plugin,
// and disk services ("bytedcli ... service unavailable", "Feishu API rate limit
// exceeded", "disk quota exhausted"). They classify only when the caller vouches
// for provider provenance via `origin: 'provider'`.
const REASON_QUOTA_GENERIC_RE =
  /\b(?:rate[\s_-]?limit(?:ed|[\s_-]?exceeded)?|too\s+many\s+requests|quota[\s_-]?(?:exhausted|exceeded|reached)|usage[\s_-]?limit(?:ed|\s+(?:exceeded|reached))?)\b/i;
const REASON_OVERLOAD_GENERIC_RE =
  /\b(?:service\s+unavailable|temporarily\s+unavailable)\b/i;

const RETRY_AFTER_SCALAR_RE =
  /^(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)?$/i;

const RETRY_AFTER_HEADER_IN_TEXT_RE =
  /\bretry[-_ ]after["']?\s*[:=]\s*["']?(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)(?!\d|[-:])\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)?\b/gi;

const RETRY_AFTER_DATE_IN_TEXT_RE =
  /\bretry[-_ ]after["']?\s*[:=]\s*["']?((?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT)/gi;

const VALID_RESET_REASONS: ReadonlySet<string> = new Set([
  'turn_succeeded',
  'human_reply',
  'manual_retry',
  'manual_resume',
]);

// ─── Small Pure Helpers ──────────────────────────────────────────────────────

/** Strip ASCII control characters, collapse whitespace, trim, and bound length. */
function sanitizeBoundedText(raw: unknown, maxChars: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length <= maxChars ? cleaned : cleaned.slice(0, maxChars);
}

/** Strip ASCII control characters and whitespace around an opaque token/id. */
function sanitizeBoundedToken(raw: unknown, maxChars: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, '').trim();
  if (!cleaned) return undefined;
  return cleaned.length <= maxChars ? cleaned : cleaned.slice(0, maxChars);
}

function unitToMs(unit: string | undefined): number {
  const u = (unit ?? 's').toLowerCase();
  if (u === 'ms' || u.startsWith('millisecond')) return 1;
  if (u === 'm' || u.startsWith('min')) return 60_000;
  if (u === 'h' || u.startsWith('hr') || u.startsWith('hour')) return 3_600_000;
  return 1_000;
}

function clampCooldownMs(ms: number, maxCooldownMs: number): number | undefined {
  if (!Number.isFinite(ms)) return undefined;
  if (ms <= 0) return 0;
  return Math.min(maxCooldownMs, Math.round(ms));
}

function normalizeSafeTimestamp(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return undefined;
  return Math.min(raw, Number.MAX_SAFE_INTEGER);
}

function safeAddTimestamp(base: number, delta: number): number {
  const safeBase = normalizeSafeTimestamp(base) ?? 0;
  if (!Number.isFinite(delta) || delta <= 0) return safeBase;
  const remaining = Number.MAX_SAFE_INTEGER - safeBase;
  if (delta >= remaining) return Number.MAX_SAFE_INTEGER;
  return safeBase + delta;
}

function saturatingIncrementSafeInt(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) return 1;
  return value >= Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : value + 1;
}

function scaleFiniteDurationMs(amount: number, unitMs: number, maxCooldownMs: number): number | undefined {
  if (!Number.isFinite(amount)) return undefined;
  if (amount <= 0) return 0;
  const scaled = amount * unitMs;
  if (!Number.isFinite(scaled) || scaled >= maxCooldownMs) return maxCooldownMs;
  return scaled;
}

function diffDurationMs(targetAtMs: number, now: number, maxCooldownMs: number): number | undefined {
  if (!Number.isFinite(targetAtMs) || !Number.isFinite(now)) return undefined;
  const diff = targetAtMs - now;
  if (diff <= 0) return 0;
  if (!Number.isFinite(diff) || diff >= maxCooldownMs) return maxCooldownMs;
  return diff;
}

function resolveOptions(opts?: ProviderOverloadCircuitOptions): Required<ProviderOverloadCircuitOptions> {
  const tripThreshold =
    typeof opts?.tripThreshold === 'number' && Number.isSafeInteger(opts.tripThreshold) && opts.tripThreshold >= 1
      ? opts.tripThreshold
      : DEFAULT_TRIP_THRESHOLD;
  const rawMax =
    typeof opts?.maxCooldownMs === 'number' && Number.isFinite(opts.maxCooldownMs) && opts.maxCooldownMs >= 1
      ? Math.min(MAX_SAFE_DURATION_MS, Math.round(opts.maxCooldownMs))
      : DEFAULT_MAX_COOLDOWN_MS;
  const rawBase =
    typeof opts?.baseCooldownMs === 'number' && Number.isFinite(opts.baseCooldownMs) && opts.baseCooldownMs >= 1
      ? Math.min(MAX_SAFE_DURATION_MS, Math.round(opts.baseCooldownMs))
      : DEFAULT_BASE_COOLDOWN_MS;
  const maxCooldownMs = rawMax;
  const baseCooldownMs = Math.min(rawBase, maxCooldownMs);
  const halfOpenProbeTimeoutMs =
    typeof opts?.halfOpenProbeTimeoutMs === 'number'
    && Number.isFinite(opts.halfOpenProbeTimeoutMs)
    && opts.halfOpenProbeTimeoutMs >= 1
      ? Math.min(MAX_SAFE_DURATION_MS, Math.round(opts.halfOpenProbeTimeoutMs))
      : DEFAULT_HALF_OPEN_PROBE_TIMEOUT_MS;
  const cardPostPendingTimeoutMs =
    typeof opts?.cardPostPendingTimeoutMs === 'number'
    && Number.isFinite(opts.cardPostPendingTimeoutMs)
    && opts.cardPostPendingTimeoutMs >= 1
      ? Math.min(MAX_SAFE_DURATION_MS, Math.round(opts.cardPostPendingTimeoutMs))
      : DEFAULT_CARD_POST_PENDING_TIMEOUT_MS;
  return { tripThreshold, baseCooldownMs, maxCooldownMs, halfOpenProbeTimeoutMs, cardPostPendingTimeoutMs };
}

function computeExponentialBackoffMs(openCount: number, baseCooldownMs: number, maxCooldownMs: number): number {
  const exponent = Math.max(0, openCount - 1);
  const scaled = baseCooldownMs * (2 ** Math.min(exponent, 30));
  if (!Number.isFinite(scaled) || scaled >= maxCooldownMs) return maxCooldownMs;
  return Math.max(0, Math.round(scaled));
}

function isExcludedErrorCode(normalizedCode: string): boolean {
  if (EXCLUDED_NON_PROVIDER_ERROR_CODES.has(normalizedCode)) return true;
  if (normalizedCode.startsWith('recovery_')) return true;
  const head = normalizedCode.split(':')[0]!;
  return EXCLUDED_ERROR_CODE_PREFIXES.includes(head);
}

// ─── Public Classifier & Retry-After Parsing ─────────────────────────────────

/**
 * Classify a turn failure into an upstream provider failure family:
 * - `'overload'` for 529/503, `provider_server_error`, capacity/overload errors
 * - `'quota'` for 429, `provider_rate_limited`, `codex_rate_limited`, quota/rate limits
 * - `null` for all non-provider, local, auth, validation, and user-abort errors
 */
export function classifyProviderFailureFamily(
  input: ProviderFailureClassificationInput | null | undefined,
): ProviderFailureFamily | null {
  if (!input || typeof input !== 'object') return null;

  const status =
    typeof input.httpStatus === 'number' && Number.isInteger(input.httpStatus)
      ? input.httpStatus
      : undefined;

  if (status !== undefined && EXCLUDED_HTTP_STATUSES.has(status)) {
    return null;
  }

  const normalizedCode =
    typeof input.errorCode === 'string'
      ? input.errorCode.replace(/[\u0000-\u001f\u007f]+/g, '').trim().toLowerCase()
      : '';

  if (normalizedCode) {
    if (isExcludedErrorCode(normalizedCode)) return null;
    if (QUOTA_ERROR_CODES.has(normalizedCode) || PROVIDER_QUOTA_CODE_RE.test(normalizedCode)) {
      return 'quota';
    }
    if (OVERLOAD_ERROR_CODES.has(normalizedCode) || PROVIDER_OVERLOAD_CODE_RE.test(normalizedCode)) {
      return 'overload';
    }
  }

  if (status === 429) return 'quota';
  if (status === 529 || status === 503) return 'overload';

  if (typeof input.reason === 'string' && input.reason.trim()) {
    // Caller asserts this text is a local / IM / auth / bridge failure: do not
    // heuristically scan it for provider wording.
    if (input.origin === 'local') return null;
    const scanned = input.reason.length > REASON_SCAN_MAX_CHARS
      ? input.reason.slice(0, REASON_SCAN_MAX_CHARS)
      : input.reason;
    return classifyReasonText(scanned, input.origin);
  }

  return null;
}

/**
 * Tiered free-text classification. Explicit status numbers and provider-coined
 * phrases are high precision. Generic HTTP reason phrases ("service
 * unavailable", "rate limit exceeded", "quota exhausted") are shared with
 * local/IM/auth/disk services and only classify when the caller supplies
 * trusted `origin: 'provider'`.
 */
function classifyReasonText(scanned: string, origin: ProviderFailureOrigin | null | undefined): ProviderFailureFamily | null {
  if (REASON_QUOTA_STATUS_RE.test(scanned)) return 'quota';
  if (REASON_OVERLOAD_STATUS_RE.test(scanned)) return 'overload';
  if (REASON_QUOTA_STRONG_RE.test(scanned)) return 'quota';
  if (REASON_OVERLOAD_STRONG_RE.test(scanned)) return 'overload';
  if (origin === 'provider') {
    if (REASON_QUOTA_GENERIC_RE.test(scanned)) return 'quota';
    if (REASON_OVERLOAD_GENERIC_RE.test(scanned)) return 'overload';
  }
  return null;
}

/**
 * Extract a provider-supplied retry delay in milliseconds from structured
 * fields, HTTP `Retry-After` values, epoch hints, or diagnostic text.
 *
 * Every parseable hint is collected and the LATEST (largest delay) wins: a
 * smaller structured header must not shadow a later hint embedded in the
 * diagnostic text. The result is clamped to `[0, maxCooldownMs]`; `undefined`
 * means no valid/finite hint was present.
 */
export function extractProviderRetryAfterMs(
  opts: ExtractProviderRetryAfterOptions | null | undefined,
): number | undefined {
  if (!opts || typeof opts !== 'object') return undefined;

  const maxCooldownMs =
    typeof opts.maxCooldownMs === 'number' && Number.isFinite(opts.maxCooldownMs) && opts.maxCooldownMs >= 0
      ? Math.min(MAX_SAFE_DURATION_MS, Math.round(opts.maxCooldownMs))
      : DEFAULT_MAX_COOLDOWN_MS;
  const now = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now();

  let maxCandidateMs: number | undefined;
  const considerCandidate = (ms: number | undefined): void => {
    if (ms === undefined || !Number.isFinite(ms)) return;
    const clamped = clampCooldownMs(ms, maxCooldownMs);
    if (clamped === undefined) return;
    if (maxCandidateMs === undefined || clamped > maxCandidateMs) {
      maxCandidateMs = clamped;
    }
  };

  if (typeof opts.retryAfterMs === 'number') {
    considerCandidate(scaleFiniteDurationMs(opts.retryAfterMs, 1, maxCooldownMs));
  }
  if (typeof opts.retryAfterSeconds === 'number') {
    considerCandidate(scaleFiniteDurationMs(opts.retryAfterSeconds, 1_000, maxCooldownMs));
  }

  if (opts.retryAfter !== undefined && opts.retryAfter !== null) {
    if (typeof opts.retryAfter === 'number') {
      considerCandidate(scaleFiniteDurationMs(opts.retryAfter, 1_000, maxCooldownMs));
    } else if (typeof opts.retryAfter === 'string') {
      const bounded = opts.retryAfter.length > MAX_RETRY_AFTER_HEADER_CHARS
        ? opts.retryAfter.slice(0, MAX_RETRY_AFTER_HEADER_CHARS)
        : opts.retryAfter;
      const trimmed = bounded.trim();
      if (trimmed) {
        const scalar = RETRY_AFTER_SCALAR_RE.exec(trimmed);
        if (scalar) {
          considerCandidate(scaleFiniteDurationMs(Number(scalar[1]), unitToMs(scalar[2]), maxCooldownMs));
        } else {
          const parsedDate = Date.parse(trimmed);
          considerCandidate(diffDurationMs(parsedDate, now, maxCooldownMs));
        }
      }
    }
  }

  if (typeof opts.providerRetryAtMs === 'number') {
    considerCandidate(diffDurationMs(opts.providerRetryAtMs, now, maxCooldownMs));
  }

  if (typeof opts.reason === 'string' && opts.reason.length > 0) {
    // Absolute/relative hints understood by the shared retry-hint parser. Its
    // forward window drops hints more than 6h out, so the raw header scan below
    // still contributes those (and they get clamped to maxCooldownMs).
    const parsedAt = parseProviderRetryAtMs(opts.reason, now);
    if (parsedAt !== undefined) considerCandidate(diffDurationMs(parsedAt, now, maxCooldownMs));

    const scanned = opts.reason.length > REASON_SCAN_MAX_CHARS
      ? opts.reason.slice(0, REASON_SCAN_MAX_CHARS)
      : opts.reason;
    if (scanned.trim()) {
      for (const match of scanned.matchAll(RETRY_AFTER_HEADER_IN_TEXT_RE)) {
        considerCandidate(scaleFiniteDurationMs(Number(match[1]), unitToMs(match[2]), maxCooldownMs));
      }
      // HTTP-date headers: the shared parser drops hints beyond its 6h forward
      // window, but this layer clamps everything to maxCooldownMs anyway, so keep
      // the raw date candidate here (a 9h-out date becomes the 30m cap).
      for (const match of scanned.matchAll(RETRY_AFTER_DATE_IN_TEXT_RE)) {
        const at = Date.parse(match[1]!);
        considerCandidate(diffDurationMs(at, now, maxCooldownMs));
      }
    }
  }

  return maxCandidateMs;
}

// ─── Circuit State Factory & Transitions ─────────────────────────────────────

export function createInitialProviderOverloadCircuitState(): ProviderOverloadCircuitState {
  return {
    version: PROVIDER_OVERLOAD_CIRCUIT_SCHEMA_VERSION,
    status: 'closed',
    consecutiveCount: 0,
    openCount: 0,
  };
}

/**
 * Record a turn failure against the session's provider circuit breaker and
 * compute the failure-card coalescing decision.
 *
 * Non-provider failures classify to `null` and leave state untouched.
 */
export function recordProviderFailure(
  state: ProviderOverloadCircuitState | undefined,
  input: ProviderFailureRecordInput,
  now: number,
  opts?: ProviderOverloadCircuitOptions,
): RecordProviderFailureResult {
  const prev = state ?? createInitialProviderOverloadCircuitState();
  const family = classifyProviderFailureFamily(input);
  if (family === null) {
    return {
      classified: false,
      state: prev,
      family: null,
      newlyTripped: false,
      cardDecision: null,
    };
  }

  const resolved = resolveOptions(opts);
  const fallbackNow = normalizeSafeTimestamp(prev.lastFailedAt) ?? 0;
  const effectiveNow = normalizeSafeTimestamp(now) ?? fallbackNow;

  const prevConsecutiveCount =
    typeof prev.consecutiveCount === 'number'
    && Number.isSafeInteger(prev.consecutiveCount)
    && prev.consecutiveCount > 0
      ? prev.consecutiveCount
      : 0;
  const sameFamily = prev.family === family && prevConsecutiveCount > 0;
  const consecutiveCount = sameFamily ? saturatingIncrementSafeInt(prevConsecutiveCount) : 1;
  const prevFirstFailedAt = normalizeSafeTimestamp(prev.firstFailedAt);
  // Preserve `firstFailedAt <= lastFailedAt` even across backwards NTP clock skew.
  const firstFailedAt =
    sameFamily && prevFirstFailedAt !== undefined
      ? Math.min(prevFirstFailedAt, effectiveNow)
      : effectiveNow;
  const lastErrorCode = sanitizeBoundedToken(input.errorCode, MAX_ERROR_CODE_CHARS);
  const lastTriggerSummary = sanitizeBoundedText(input.triggerSummary, MAX_TRIGGER_SUMMARY_CHARS);

  const retryAfterMs = extractProviderRetryAfterMs({
    retryAfterMs: input.retryAfterMs,
    retryAfterSeconds: input.retryAfterSeconds,
    retryAfter: input.retryAfter,
    providerRetryAtMs: input.providerRetryAtMs,
    reason: input.reason,
    now: effectiveNow,
    maxCooldownMs: resolved.maxCooldownMs,
  });

  const wasHalfOpenProbe = prev.status === 'half_open' || prev.halfOpenProbeInFlight === true;
  const wasOpen = prev.status === 'open' || wasHalfOpenProbe;
  const prevCooldownUntil = normalizeSafeTimestamp(prev.cooldownUntil);
  const cooldownElapsed =
    prev.status === 'open' && (prevCooldownUntil === undefined || effectiveNow >= prevCooldownUntil);
  const prevOpenCount =
    typeof prev.openCount === 'number' && Number.isSafeInteger(prev.openCount) && prev.openCount >= 1
      ? prev.openCount
      : 1;

  let nextStatus: ProviderCircuitStatus;
  let nextOpenCount: number;
  let cooldownUntil: number | undefined;
  let newlyTripped = false;

  if (wasHalfOpenProbe) {
    // Half-open probe failed: immediately re-enter open state with next exponential backoff step.
    nextOpenCount = saturatingIncrementSafeInt(prevOpenCount);
    const backoffMs = computeExponentialBackoffMs(nextOpenCount, resolved.baseCooldownMs, resolved.maxCooldownMs);
    const cooldownMs = retryAfterMs !== undefined
      ? Math.min(resolved.maxCooldownMs, Math.max(backoffMs, retryAfterMs))
      : backoffMs;
    nextStatus = 'open';
    cooldownUntil = safeAddTimestamp(effectiveNow, cooldownMs);
    newlyTripped = false;
  } else if (!wasOpen && consecutiveCount >= resolved.tripThreshold) {
    // Threshold reached from closed state: trip open.
    nextOpenCount = 1;
    const backoffMs = computeExponentialBackoffMs(nextOpenCount, resolved.baseCooldownMs, resolved.maxCooldownMs);
    const cooldownMs = retryAfterMs !== undefined
      ? Math.min(resolved.maxCooldownMs, Math.max(backoffMs, retryAfterMs))
      : backoffMs;
    nextStatus = 'open';
    cooldownUntil = safeAddTimestamp(effectiveNow, cooldownMs);
    newlyTripped = true;
  } else if (prev.status === 'open') {
    // Already open (not an active half-open probe).
    if (cooldownElapsed) {
      nextOpenCount = saturatingIncrementSafeInt(prevOpenCount);
      const backoffMs = computeExponentialBackoffMs(nextOpenCount, resolved.baseCooldownMs, resolved.maxCooldownMs);
      const cooldownMs = retryAfterMs !== undefined
        ? Math.min(resolved.maxCooldownMs, Math.max(backoffMs, retryAfterMs))
        : backoffMs;
      nextStatus = 'open';
      cooldownUntil = safeAddTimestamp(effectiveNow, cooldownMs);
    } else {
      nextOpenCount = prevOpenCount;
      nextStatus = 'open';
      const maxAllowedUntil = safeAddTimestamp(effectiveNow, resolved.maxCooldownMs);
      const existingUntil = Math.min(prevCooldownUntil!, maxAllowedUntil);
      const retryUntil = retryAfterMs !== undefined
        ? safeAddTimestamp(effectiveNow, Math.min(resolved.maxCooldownMs, retryAfterMs))
        : existingUntil;
      cooldownUntil = Math.max(existingUntil, retryUntil);
    }
    newlyTripped = false;
  } else {
    nextStatus = 'closed';
    nextOpenCount = 0;
    cooldownUntil = undefined;
    newlyTripped = false;
  }

  const cardMessageId = sameFamily ? sanitizeBoundedToken(prev.cardMessageId, MAX_ID_CHARS) : undefined;
  const cardPostedAt = cardMessageId ? normalizeSafeTimestamp(prev.cardPostedAt) : undefined;
  const confirmedEverPosted = sameFamily ? (prev.episodeCardEverPosted === true || !!cardMessageId) : false;

  // Card-post generation fencing. Every `post_new` mints a fresh monotonic
  // generation; async receipts must echo it. While a post is in flight the
  // same episode coalesces further failures instead of minting a second card.
  const prevCardGeneration =
    typeof prev.cardGeneration === 'number' && Number.isSafeInteger(prev.cardGeneration) && prev.cardGeneration >= 0
      ? prev.cardGeneration
      : 0;
  const pendingGeneration =
    sameFamily && typeof prev.pendingCardGeneration === 'number'
      ? prev.pendingCardGeneration
      : undefined;
  const pendingAt = sameFamily ? normalizeSafeTimestamp(prev.pendingCardAt) : undefined;
  const pendingLive =
    pendingGeneration !== undefined
    && Number.isSafeInteger(pendingGeneration)
    && pendingGeneration >= 1
    && (prevCardGeneration === 0 || pendingGeneration === prevCardGeneration)
    && pendingAt !== undefined
    && effectiveNow >= pendingAt
    && effectiveNow - pendingAt < resolved.cardPostPendingTimeoutMs;
  // A pending post that aged out, lost its timestamp, or predates a backwards
  // clock skew is an UNCERTAIN publish: the card may exist even though its
  // receipt was lost. Its replacement must not re-@ the user.
  const abandonedPending = sameFamily && prev.pendingCardGeneration !== undefined && !pendingLive;
  const episodeCardEverPosted = confirmedEverPosted || abandonedPending;

  let cardGeneration = prevCardGeneration;
  let nextPendingGeneration: number | undefined;
  let nextPendingAt: number | undefined;
  let cardAction: ProviderFailureCardDecision['action'];
  let decisionGeneration: number | undefined;

  if (cardMessageId) {
    cardAction = 'update_in_place';
  } else if (pendingLive) {
    cardAction = 'coalesce_pending';
    cardGeneration = Math.max(prevCardGeneration, pendingGeneration!);
    decisionGeneration = pendingGeneration;
    nextPendingGeneration = pendingGeneration;
    nextPendingAt = pendingAt;
  } else {
    cardAction = 'post_new';
    cardGeneration = saturatingIncrementSafeInt(prevCardGeneration);
    decisionGeneration = cardGeneration;
    nextPendingGeneration = cardGeneration;
    nextPendingAt = effectiveNow;
  }

  const nextState: ProviderOverloadCircuitState = {
    version: PROVIDER_OVERLOAD_CIRCUIT_SCHEMA_VERSION,
    status: nextStatus,
    family,
    consecutiveCount,
    openCount: nextOpenCount,
    firstFailedAt,
    lastFailedAt: effectiveNow,
    ...(lastErrorCode ? { lastErrorCode } : {}),
    ...(lastTriggerSummary ? { lastTriggerSummary } : {}),
    ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
    ...(cardMessageId ? { cardMessageId } : {}),
    ...(cardPostedAt !== undefined ? { cardPostedAt } : {}),
    ...(episodeCardEverPosted ? { episodeCardEverPosted: true } : {}),
    cardGeneration,
    ...(nextPendingGeneration !== undefined
      ? { pendingCardGeneration: nextPendingGeneration, pendingCardAt: nextPendingAt }
      : {}),
    ...(prev.manualPause ? { manualPause: { ...prev.manualPause } } : {}),
  };

  const paused = nextState.manualPause?.paused === true;
  const cardBase = {
    consecutiveCount,
    family,
    ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
    paused,
  };
  let cardDecision: ProviderFailureCardDecision;
  if (cardAction === 'update_in_place') {
    cardDecision = {
      action: 'update_in_place',
      cardMessageId,
      suppressMention: true,
      ...cardBase,
    };
  } else if (cardAction === 'coalesce_pending') {
    cardDecision = {
      action: 'coalesce_pending',
      cardGeneration: decisionGeneration,
      suppressMention: true,
      ...cardBase,
    };
  } else {
    cardDecision = {
      action: 'post_new',
      cardGeneration: decisionGeneration,
      suppressMention: episodeCardEverPosted,
      ...cardBase,
    };
  }

  return {
    classified: true,
    state: nextState,
    family,
    newlyTripped,
    cardDecision,
  };
}

/**
 * Record the Feishu message ID of a newly posted episode card so subsequent
 * same-family failures update it in place.
 *
 * `cardGeneration` is the generation echoed from the `post_new` decision that
 * produced this card. A receipt settles ONLY a live pending generation:
 *   - matching the current `pendingCardGeneration` → record the id;
 *   - any other generation, or no live pending (duplicate after settle, receipt
 *     after `markEpisodeCardUneditable` / reset / cancel) → state unchanged.
 * Returning the settled state unchanged for an identical duplicate receipt is
 * naturally idempotent. The monotonic `cardGeneration` high-water survives
 * reset, so a pre-reset receipt can never re-attach the old card to a new
 * episode that happens to reuse a small generation number.
 */
export function recordEpisodeCardPosted(
  state: ProviderOverloadCircuitState | undefined,
  cardMessageId: string,
  now: number,
  cardGeneration: number,
): ProviderOverloadCircuitState {
  const prev = state ?? createInitialProviderOverloadCircuitState();
  const cleanId = sanitizeBoundedToken(cardMessageId, MAX_ID_CHARS);
  if (!cleanId || !prev.family || !Number.isSafeInteger(prev.consecutiveCount) || prev.consecutiveCount <= 0) {
    return prev;
  }
  if (!Number.isSafeInteger(cardGeneration) || cardGeneration < 1) return prev;
  // A receipt can only settle a post that is currently in flight for this exact
  // generation. Once settled/withdrawn/reset there is no live pending, so a
  // late or duplicate receipt is rejected (idempotent duplicates no-op too).
  if (prev.pendingCardGeneration === undefined || cardGeneration !== prev.pendingCardGeneration) {
    return prev;
  }

  const postedAt = normalizeSafeTimestamp(now) ?? normalizeSafeTimestamp(prev.lastFailedAt);
  const prevCardGeneration =
    typeof prev.cardGeneration === 'number' && Number.isSafeInteger(prev.cardGeneration) && prev.cardGeneration >= 0
      ? prev.cardGeneration
      : 0;
  const {
    pendingCardGeneration: _settledPending,
    pendingCardAt: _settledPendingAt,
    ...rest
  } = prev;
  return {
    ...rest,
    cardMessageId: cleanId,
    ...(postedAt !== undefined ? { cardPostedAt: postedAt } : {}),
    episodeCardEverPosted: true,
    cardGeneration: Math.max(prevCardGeneration, cardGeneration),
  };
}

/**
 * Outcome of cancelling an in-flight card POST.
 * - `'failed'`: the publish definitely did not create a card (e.g. a clear
 *   error response / rejected request); the next attempt is the first alert and
 *   may mention the user.
 * - `'unknown'`: the request may have reached Feishu and created a card even
 *   though the result was lost (caller-side timeout / abort / ambiguous network
 *   error); the next replacement suppresses the mention to avoid duplicate @.
 */
export type ProviderCardPostCancelOutcome = 'failed' | 'unknown';

/**
 * Cancel an in-flight card POST. `cardGeneration` is REQUIRED and must match the
 * current pending generation, so a stale/old failure callback can never clear a
 * newer episode's pending post.
 *
 * Pass `outcome: 'unknown'` for a caller-side timeout where the card may
 * already exist; this remembers the uncertain attempt so the next replacement
 * card suppresses its mention. Defaults to `'failed'` (a definite publish
 * failure), which leaves mention enabled for the first real alert.
 */
export function cancelPendingCardPost(
  state: ProviderOverloadCircuitState | undefined,
  cardGeneration: number,
  outcome: ProviderCardPostCancelOutcome = 'failed',
): ProviderOverloadCircuitState {
  const prev = state ?? createInitialProviderOverloadCircuitState();
  if (prev.pendingCardGeneration === undefined) return prev;
  if (!Number.isSafeInteger(cardGeneration) || cardGeneration < 0) return prev;
  if (cardGeneration !== prev.pendingCardGeneration) return prev;
  const {
    pendingCardGeneration: _cancelledPending,
    pendingCardAt: _cancelledPendingAt,
    ...rest
  } = prev;
  return {
    ...rest,
    ...(outcome === 'unknown' ? { episodeCardEverPosted: true } : {}),
  };
}

/**
 * Mark the active episode card as uneditable/withdrawn/expired so the next
 * same-family failure posts a fallback replacement card with
 * `suppressMention: true` (zero repeated `@` spam).
 */
export function markEpisodeCardUneditable(
  state: ProviderOverloadCircuitState | undefined,
  cardMessageId: string,
): ProviderOverloadCircuitState {
  const prev = state ?? createInitialProviderOverloadCircuitState();
  if (!prev.cardMessageId) return prev;
  const cleanId = sanitizeBoundedToken(cardMessageId, MAX_ID_CHARS);
  if (!cleanId || prev.cardMessageId !== cleanId) return prev;

  const {
    cardMessageId: _droppedId,
    cardPostedAt: _droppedAt,
    pendingCardGeneration: _droppedPending,
    pendingCardAt: _droppedPendingAt,
    ...rest
  } = prev;
  return {
    ...rest,
    episodeCardEverPosted: true,
  };
}

/**
 * Decide whether an automated trigger (scheduled task, webhook, auto-wake, etc.)
 * may be admitted for this session at `now`.
 *
 * When cooldown has elapsed, atomically transitions the returned state to
 * `status: 'half_open'` with `halfOpenProbeInFlight: true` and
 * `halfOpenProbeStartedAt: now` so concurrent triggers receive
 * `'block_probe_in_flight'`.
 */
export function evaluateAutomatedTriggerAdmission(
  state: ProviderOverloadCircuitState | undefined,
  now: number,
  opts?: Pick<ProviderOverloadCircuitOptions, 'halfOpenProbeTimeoutMs' | 'maxCooldownMs'>,
): AutomatedTriggerAdmissionResult {
  const prev = state ?? createInitialProviderOverloadCircuitState();

  if (prev.manualPause?.paused === true) {
    return {
      decision: 'block_manual_pause',
      allowed: false,
      state: prev,
    };
  }

  if (prev.status === 'closed') {
    return {
      decision: 'allow',
      allowed: true,
      state: prev,
    };
  }

  const effectiveNow = normalizeSafeTimestamp(now);
  if (effectiveNow === undefined) {
    return {
      decision: 'block_cooldown',
      allowed: false,
      state: prev,
    };
  }

  const resolved = resolveOptions(opts);
  const probeTimeoutMs = resolved.halfOpenProbeTimeoutMs;
  const maxCooldownMs = resolved.maxCooldownMs;

  if (prev.status === 'half_open' || prev.halfOpenProbeInFlight === true) {
    const startedAt = normalizeSafeTimestamp(prev.halfOpenProbeStartedAt);
    if (startedAt !== undefined) {
      const elapsed = effectiveNow - startedAt;
      if (elapsed >= 0 && elapsed < probeTimeoutMs) {
        const remaining = Math.max(1, Math.ceil(probeTimeoutMs - elapsed));
        return {
          decision: 'block_probe_in_flight',
          allowed: false,
          retryAfterMs: remaining,
          state: prev,
        };
      }
    }
    // Previous probe hung past `halfOpenProbeTimeoutMs`, lost its timestamp,
    // or predates a backwards clock skew (`effectiveNow < startedAt`): allow a fresh probe.
    const nextState: ProviderOverloadCircuitState = {
      ...prev,
      status: 'half_open',
      halfOpenProbeInFlight: true,
      halfOpenProbeStartedAt: effectiveNow,
    };
    return {
      decision: 'allow_half_open_probe',
      allowed: true,
      state: nextState,
    };
  }

  // status === 'open'
  if (prev.cooldownUntil !== undefined && Number.isFinite(prev.cooldownUntil) && effectiveNow < prev.cooldownUntil) {
    const remainingMs = prev.cooldownUntil - effectiveNow;
    if (remainingMs > maxCooldownMs) {
      // Backwards clock skew pushed the stored deadline beyond `maxCooldownMs`:
      // re-anchor `cooldownUntil` so a single clock jump cannot lock the session indefinitely.
      const clampedUntil = safeAddTimestamp(effectiveNow, maxCooldownMs);
      const nextState: ProviderOverloadCircuitState = {
        ...prev,
        cooldownUntil: clampedUntil,
      };
      return {
        decision: 'block_cooldown',
        allowed: false,
        retryAfterMs: Math.max(1, Math.ceil(clampedUntil - effectiveNow)),
        state: nextState,
      };
    }
    return {
      decision: 'block_cooldown',
      allowed: false,
      retryAfterMs: Math.max(1, Math.ceil(remainingMs)),
      state: prev,
    };
  }

  const nextState: ProviderOverloadCircuitState = {
    ...prev,
    status: 'half_open',
    halfOpenProbeInFlight: true,
    halfOpenProbeStartedAt: effectiveNow,
  };
  return {
    decision: 'allow_half_open_probe',
    allowed: true,
    state: nextState,
  };
}

/**
 * Manually pause all automated triggers for this session until resumed or reset
 * by a human reply / manual retry.
 */
export function pauseAutomatedTriggers(
  state: ProviderOverloadCircuitState | undefined,
  actorOpenId: string | undefined,
  now: number,
  reason?: string,
): ProviderOverloadCircuitState {
  const prev = state ?? createInitialProviderOverloadCircuitState();
  const effectiveNow = normalizeSafeTimestamp(now) ?? 0;
  const cleanActor = sanitizeBoundedToken(actorOpenId, MAX_ID_CHARS);
  const cleanReason = sanitizeBoundedText(reason, MAX_PAUSE_REASON_CHARS);

  const {
    halfOpenProbeInFlight: _droppedProbe,
    halfOpenProbeStartedAt: _droppedProbeAt,
    ...rest
  } = prev;

  const manualPause: ProviderManualPauseState = {
    paused: true,
    pausedAt: effectiveNow,
    ...(cleanActor ? { actorOpenId: cleanActor } : {}),
    ...(cleanReason ? { reason: cleanReason } : {}),
  };

  if (rest.status === 'half_open' || rest.status === 'open') {
    const hasValidOpenCore =
      (rest.family === 'overload' || rest.family === 'quota')
      && typeof rest.consecutiveCount === 'number'
      && Number.isSafeInteger(rest.consecutiveCount)
      && rest.consecutiveCount > 0
      && typeof rest.openCount === 'number'
      && Number.isSafeInteger(rest.openCount)
      && rest.openCount >= 1;

    if (hasValidOpenCore) {
      const validCooldownUntil = normalizeSafeTimestamp(rest.cooldownUntil) ?? effectiveNow;
      return {
        ...rest,
        status: 'open',
        cooldownUntil: validCooldownUntil,
        manualPause,
      };
    }

    const {
      cooldownUntil: _droppedCooldown,
      ...withoutCooldown
    } = rest;
    const hasActiveEpisode =
      (withoutCooldown.family === 'overload' || withoutCooldown.family === 'quota')
      && typeof withoutCooldown.consecutiveCount === 'number'
      && Number.isSafeInteger(withoutCooldown.consecutiveCount)
      && withoutCooldown.consecutiveCount > 0;
    if (hasActiveEpisode) {
      return {
        ...withoutCooldown,
        status: 'closed',
        openCount: 0,
        manualPause,
      };
    }
    const {
      family: _droppedFamily,
      firstFailedAt: _droppedFirst,
      lastFailedAt: _droppedLast,
      cardMessageId: _droppedCardId,
      cardPostedAt: _droppedCardPostedAt,
      pendingCardGeneration: _droppedPendingGen,
      pendingCardAt: _droppedPendingAt,
      ...cleanBase
    } = withoutCooldown;
    return {
      ...cleanBase,
      status: 'closed',
      consecutiveCount: 0,
      openCount: 0,
      manualPause,
    };
  }

  return {
    ...rest,
    manualPause,
  };
}

/**
 * Lift manual pause and cleanly reset the circuit breaker to closed.
 */
export function resumeAutomatedTriggers(
  state: ProviderOverloadCircuitState | undefined,
  now: number,
): ProviderOverloadCircuitState {
  return resetProviderOverloadCircuit(state, 'manual_resume', now);
}

/**
 * Clear active episode, streak, cooldown, card, and probe state.
 *
 * `turn_succeeded` (an automatic turn completing, possibly one already in flight
 * when a human paused) clears the failure episode but deliberately KEEPS an
 * explicit `manualPause`: an operator pause is lifted only by a human reply, an
 * accepted manual retry, or `manual_resume`. The other reasons are human
 * actions and clear the pause as well.
 */
export function resetProviderOverloadCircuit(
  state: ProviderOverloadCircuitState | undefined,
  reason: ProviderCircuitResetReason,
  now?: number,
): ProviderOverloadCircuitState {
  const validReason = VALID_RESET_REASONS.has(reason) ? reason : 'turn_succeeded';
  const resetAt = normalizeSafeTimestamp(now);
  // The card-generation high-water is a monotonic fencing counter, not episode
  // content: keep it across resets so a receipt from a pre-reset episode can
  // never be re-accepted as generation 1 of the new episode.
  const generationHighWater =
    typeof state?.cardGeneration === 'number'
    && Number.isSafeInteger(state.cardGeneration)
    && state.cardGeneration >= 0
      ? state.cardGeneration
      : undefined;
  const base: ProviderOverloadCircuitState = {
    version: PROVIDER_OVERLOAD_CIRCUIT_SCHEMA_VERSION,
    status: 'closed',
    consecutiveCount: 0,
    openCount: 0,
    lastResetReason: validReason,
    ...(resetAt !== undefined ? { lastResetAt: resetAt } : {}),
    ...(generationHighWater !== undefined ? { cardGeneration: generationHighWater } : {}),
  };
  if (validReason === 'turn_succeeded' && state?.manualPause?.paused === true) {
    return { ...base, manualPause: { ...state.manualPause } };
  }
  return base;
}

// ─── Strict Persisted JSON Sanitizer ─────────────────────────────────────────

function parseNonNegativeTimestamp(raw: unknown): { ok: true; value: number | undefined } | { ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return { ok: false };
  return { ok: true, value: raw };
}

function parseOptionalBoundedToken(
  raw: unknown,
  maxChars: number,
): { ok: true; value: string | undefined } | { ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== 'string') return { ok: false };
  return { ok: true, value: sanitizeBoundedToken(raw, maxChars) };
}

function parseOptionalBoundedText(
  raw: unknown,
  maxChars: number,
): { ok: true; value: string | undefined } | { ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== 'string') return { ok: false };
  return { ok: true, value: sanitizeBoundedText(raw, maxChars) };
}

/**
 * Strictly validate and sanitize persisted `ProviderOverloadCircuitState` JSON.
 *
 * Fails closed (`undefined`) on corrupt shapes, unknown schema versions,
 * unknown failure families, negative/non-finite timestamps, inconsistent state
 * invariants, or wrong field types so daemon restarts never inherit poisoned
 * circuit state.
 */
export function sanitizeProviderOverloadCircuitState(
  raw: unknown,
): ProviderOverloadCircuitState | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;

  if (obj.version !== PROVIDER_OVERLOAD_CIRCUIT_SCHEMA_VERSION) return undefined;

  if (obj.status !== 'closed' && obj.status !== 'open' && obj.status !== 'half_open') {
    return undefined;
  }
  const status: ProviderCircuitStatus = obj.status;

  if (typeof obj.consecutiveCount !== 'number' || !Number.isSafeInteger(obj.consecutiveCount) || obj.consecutiveCount < 0) {
    return undefined;
  }
  if (typeof obj.openCount !== 'number' || !Number.isSafeInteger(obj.openCount) || obj.openCount < 0) {
    return undefined;
  }

  let family: ProviderFailureFamily | undefined;
  if (obj.family !== undefined) {
    if (obj.family !== 'overload' && obj.family !== 'quota') return undefined;
    family = obj.family;
  }

  // Consistency between family and consecutiveCount.
  if (obj.consecutiveCount > 0 && family === undefined) return undefined;
  if (obj.consecutiveCount === 0 && family !== undefined) return undefined;

  const firstFailedAt = parseNonNegativeTimestamp(obj.firstFailedAt);
  const lastFailedAt = parseNonNegativeTimestamp(obj.lastFailedAt);
  const cooldownUntil = parseNonNegativeTimestamp(obj.cooldownUntil);
  const cardPostedAt = parseNonNegativeTimestamp(obj.cardPostedAt);
  const halfOpenProbeStartedAt = parseNonNegativeTimestamp(obj.halfOpenProbeStartedAt);
  const lastResetAt = parseNonNegativeTimestamp(obj.lastResetAt);

  if (
    !firstFailedAt.ok
    || !lastFailedAt.ok
    || !cooldownUntil.ok
    || !cardPostedAt.ok
    || !halfOpenProbeStartedAt.ok
    || !lastResetAt.ok
  ) {
    return undefined;
  }

  if (
    firstFailedAt.value !== undefined
    && lastFailedAt.value !== undefined
    && lastFailedAt.value < firstFailedAt.value
  ) {
    return undefined;
  }

  const lastErrorCode = parseOptionalBoundedToken(obj.lastErrorCode, MAX_ERROR_CODE_CHARS);
  const lastTriggerSummary = parseOptionalBoundedText(obj.lastTriggerSummary, MAX_TRIGGER_SUMMARY_CHARS);
  const cardMessageId = parseOptionalBoundedToken(obj.cardMessageId, MAX_ID_CHARS);

  if (!lastErrorCode.ok || !lastTriggerSummary.ok || !cardMessageId.ok) {
    return undefined;
  }

  if (obj.episodeCardEverPosted !== undefined && typeof obj.episodeCardEverPosted !== 'boolean') {
    return undefined;
  }
  if (obj.halfOpenProbeInFlight !== undefined && typeof obj.halfOpenProbeInFlight !== 'boolean') {
    return undefined;
  }

  const parseOptionalGeneration = (raw: unknown): { ok: true; value: number | undefined } | { ok: false } => {
    if (raw === undefined) return { ok: true, value: undefined };
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) return { ok: false };
    return { ok: true, value: raw };
  };
  const cardGeneration = parseOptionalGeneration(obj.cardGeneration);
  const pendingCardGeneration = parseOptionalGeneration(obj.pendingCardGeneration);
  if (!cardGeneration.ok || !pendingCardGeneration.ok) return undefined;
  const pendingCardAt = parseNonNegativeTimestamp(obj.pendingCardAt);
  if (!pendingCardAt.ok) return undefined;
  // A pending post must carry its generation (>= 1) + timestamp and match the
  // latest generation; a timestamp without a pending generation is inconsistent.
  if (pendingCardGeneration.value !== undefined) {
    if (pendingCardGeneration.value < 1) return undefined;
    if (pendingCardAt.value === undefined) return undefined;
    if (cardGeneration.value === undefined || cardGeneration.value !== pendingCardGeneration.value) {
      return undefined;
    }
  } else if (pendingCardAt.value !== undefined) {
    return undefined;
  }

  let lastResetReason: ProviderCircuitResetReason | undefined;
  if (obj.lastResetReason !== undefined) {
    if (typeof obj.lastResetReason !== 'string' || !VALID_RESET_REASONS.has(obj.lastResetReason)) {
      return undefined;
    }
    lastResetReason = obj.lastResetReason as ProviderCircuitResetReason;
  }

  let manualPause: ProviderManualPauseState | undefined;
  if (obj.manualPause !== undefined) {
    if (!obj.manualPause || typeof obj.manualPause !== 'object' || Array.isArray(obj.manualPause)) {
      return undefined;
    }
    const mp = obj.manualPause as Record<string, unknown>;
    if (mp.paused !== true) return undefined;
    const pausedAt = parseNonNegativeTimestamp(mp.pausedAt);
    if (!pausedAt.ok || pausedAt.value === undefined) return undefined;
    const actorOpenId = parseOptionalBoundedToken(mp.actorOpenId, MAX_ID_CHARS);
    const reason = parseOptionalBoundedText(mp.reason, MAX_PAUSE_REASON_CHARS);
    if (!actorOpenId.ok || !reason.ok) return undefined;
    manualPause = {
      paused: true,
      pausedAt: pausedAt.value,
      ...(actorOpenId.value ? { actorOpenId: actorOpenId.value } : {}),
      ...(reason.value ? { reason: reason.value } : {}),
    };
  }

  // Status-specific invariants.
  if (status === 'open') {
    if (obj.openCount < 1 || family === undefined || cooldownUntil.value === undefined) {
      return undefined;
    }
    if (obj.halfOpenProbeInFlight === true) return undefined;
  } else if (status === 'half_open') {
    if (
      obj.openCount < 1
      || family === undefined
      || obj.halfOpenProbeInFlight !== true
      || halfOpenProbeStartedAt.value === undefined
    ) {
      return undefined;
    }
  } else {
    // status === 'closed'
    if (obj.openCount !== 0) return undefined;
    if (obj.halfOpenProbeInFlight === true) return undefined;
    if (cooldownUntil.value !== undefined) return undefined;
  }

  // Without an active failure episode (`consecutiveCount === 0`), orphaned
  // episode timestamps / card ids / pending posts are inconsistent (monotonic
  // `cardGeneration` high-water, `manualPause`, and reset metadata remain valid).
  if (obj.consecutiveCount === 0) {
    if (
      firstFailedAt.value !== undefined
      || lastFailedAt.value !== undefined
      || cardMessageId.value !== undefined
      || cardPostedAt.value !== undefined
      || pendingCardGeneration.value !== undefined
      || pendingCardAt.value !== undefined
    ) {
      return undefined;
    }
  }

  // A settled card id and an in-flight post are mutually exclusive.
  if (cardMessageId.value && pendingCardGeneration.value !== undefined) return undefined;

  const episodeCardEverPosted = obj.episodeCardEverPosted === true || Boolean(cardMessageId.value);

  return {
    version: PROVIDER_OVERLOAD_CIRCUIT_SCHEMA_VERSION,
    status,
    ...(family ? { family } : {}),
    consecutiveCount: obj.consecutiveCount,
    openCount: obj.openCount,
    ...(firstFailedAt.value !== undefined ? { firstFailedAt: firstFailedAt.value } : {}),
    ...(lastFailedAt.value !== undefined ? { lastFailedAt: lastFailedAt.value } : {}),
    ...(lastErrorCode.value ? { lastErrorCode: lastErrorCode.value } : {}),
    ...(lastTriggerSummary.value ? { lastTriggerSummary: lastTriggerSummary.value } : {}),
    ...(status !== 'closed' && cooldownUntil.value !== undefined ? { cooldownUntil: cooldownUntil.value } : {}),
    ...(cardMessageId.value ? { cardMessageId: cardMessageId.value } : {}),
    ...(cardMessageId.value && cardPostedAt.value !== undefined ? { cardPostedAt: cardPostedAt.value } : {}),
    ...(episodeCardEverPosted ? { episodeCardEverPosted: true } : {}),
    ...(cardGeneration.value !== undefined ? { cardGeneration: cardGeneration.value } : {}),
    ...(pendingCardGeneration.value !== undefined
      ? { pendingCardGeneration: pendingCardGeneration.value, pendingCardAt: pendingCardAt.value }
      : {}),
    ...(status === 'half_open' ? { halfOpenProbeInFlight: true, halfOpenProbeStartedAt: halfOpenProbeStartedAt.value } : {}),
    ...(manualPause ? { manualPause } : {}),
    ...(lastResetReason ? { lastResetReason } : {}),
    ...(lastResetAt.value !== undefined ? { lastResetAt: lastResetAt.value } : {}),
  };
}
