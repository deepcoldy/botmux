/**
 * Durable per-(receiver bot × chat × topic × sender bot) round guard for
 * unattended bot-to-bot conversations.
 *
 * Distinct from:
 *  - `BotLoopBreaker` (independent anti-runaway hard circuit breaker; stays
 *    active regardless of soft round confirmation settings).
 *  - `chatGrants` / `globalGrants` / `messageQuota` (authorization grants;
 *    hitting a round limit NEVER revokes talk authorization).
 *
 * Counting & durability semantics ("A asks → B delivers an effective final reply = 1 round"):
 *  1. Admitted bot triggers enter `bot_round_admitted_turns` in `state = 'in_flight'`
 *     with a monotonic transaction sequence (`admitted_seq`) and bounded lease
 *     (`BOT_ROUND_IN_FLIGHT_TTL_MS`). Burst triggers arriving while
 *     `completed_rounds + in_flight >= effective_budget` and
 *     `completed_rounds < effective_budget` are durably deferred (`wait_kind = 'in_flight'`)
 *     rather than overshooting the budget or emitting premature cards.
 *  2. Only an effective final reply calls `recordEffectiveReply`, transitioning
 *     `in_flight -> completed` and incrementing `completed_rounds` at most ONCE
 *     per `triggerMessageId`. Turns ending without an effective reply release
 *     their `in_flight` slot via `releaseAdmittedTurn` without incrementing
 *     `completed_rounds` or inflating `budget_rounds`.
 *  3. Monotonic `bot_round_tx_seq` strictly orders admissions, holds, and human
 *     resets even within the same millisecond.
 *  4. Outbound confirm cards and pause notices carry durable delivery states
 *     (`pending` / `sending` / `sent` / `coalesced`) with owner/lease tracking
 *     so crashes before Feishu send recover cleanly without deadlocks or
 *     duplicate cards.
 *  5. Approved held messages (both local and co-hosted peer) use a non-destructive
 *     2-phase outbox (`leaseApprovedHeldMessages` -> durable delivery ->
 *     `ackApprovedHeldMessage` or `releaseApprovedHeldMessageClaim`) so crashes
 *     or replay failures never silently lose approved triggers.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  BOT_ROUND_DEFAULT_MAX_ROUNDS,
  type BotRoundMode,
  type ResolvedBotRoundPolicy,
} from '../core/group-chat-policy.js';
import { pidNotProvablyGone } from '../utils/process-alive.js';
import { isLinuxZombie, readAttestedProcessStartIdentity } from '../utils/process-identity.js';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike, type StatementLike } from './sqlite-compat.js';

export const BOT_ROUND_GUARD_DB_FILENAME = 'bot-round-guard.sqlite';
export const BOT_ROUND_PENDING_TTL_MS = 24 * 60 * 60 * 1000; // 24h
export const BOT_ROUND_MAX_HELD_MESSAGES = 5;
export const BOT_ROUND_MAX_HELD_PAYLOAD_BYTES = 64 * 1024;
export const BOT_ROUND_HISTORY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // 7d
/** Short window to coalesce simultaneous opposite-direction cards on the same host. */
export const BOT_ROUND_DUAL_CARD_COALESCE_MS = 10_000;
/** Grace window after admission before an inactive-session probe may release an in-flight turn. */
export const BOT_ROUND_DISPATCH_GRACE_MS = 30_000; // 30s
/** Retention / heartbeat cadence hint for admitted turns (never blindly expires a live active turn). */
export const BOT_ROUND_IN_FLIGHT_TTL_MS = 10 * 60 * 1000; // 10m
/** Lease window / renewal cadence for outbound confirm cards and pause notices. */
export const BOT_ROUND_NOTIFY_LEASE_MS = 30_000; // 30s
/** Lease window / heartbeat renewal cadence for an approved held message delivery attempt. */
export const BOT_ROUND_CLAIM_LEASE_MS = 30_000; // 30s

/**
 * Explicit outcome returned by a bot-round replay callback (`resumeBotRoundMessage`
 * or `replayMessageEvent`). Fail-closed: `undefined` or unrecognized return shapes
 * normalize to `{ kind: 'retry', reason: 'replay_outcome_unknown' }` so recovery
 * NEVER deletes the sole persisted approved message on unknown or failed admission.
 */
export type BotRoundReplayOutcome =
  | { kind: 'admitted'; reason?: string }
  | { kind: 'invalidated'; reason: string }
  | { kind: 'retry'; reason: string };

/** Normalize any raw replay callback return value into a fail-closed `BotRoundReplayOutcome`. */
export function normalizeBotRoundReplayOutcome(raw: unknown): BotRoundReplayOutcome {
  if (raw && typeof raw === 'object') {
    const kind = (raw as { kind?: unknown }).kind;
    const rawReason = (raw as { reason?: unknown }).reason;
    const reason = typeof rawReason === 'string' && rawReason.trim() ? rawReason.trim() : undefined;
    if (kind === 'admitted') {
      return reason ? { kind: 'admitted', reason } : { kind: 'admitted' };
    }
    if (kind === 'invalidated') {
      return { kind: 'invalidated', reason: reason ?? 'invalidated' };
    }
    if (kind === 'retry') {
      return { kind: 'retry', reason: reason ?? 'retryable_failure' };
    }
  }
  return { kind: 'retry', reason: 'replay_outcome_unknown' };
}

const DEFAULT_PROCESS_OWNER_ID = `proc:${process.pid}:${randomUUID()}`;
const OWNER_PID_RE = /^proc:(\d+):/;
const SAFE_TOKEN = /^[A-Za-z0-9_.:-]{1,160}$/;
const VERIFIED_BOT_PEER_KEY_RE = /^(?:ou_|cli_|on_)[A-Za-z0-9_-]{1,156}$/;

/**
 * Verify that a bot-round peer key is a genuine Feishu-stamped identity token
 * (`ou_*`, `cli_*`, or `on_*`) rather than an empty value, literal `'unknown'`,
 * display name, or unverified string.
 */
export function isVerifiedBotRoundPeerKey(peerKey: string | null | undefined): peerKey is string {
  if (typeof peerKey !== 'string') return false;
  const trimmed = peerKey.trim();
  return VERIFIED_BOT_PEER_KEY_RE.test(trimmed);
}

/**
 * Resolve the effective round budget for a bucket against the LIVE configured
 * `policy`:
 *  - `pause`: ALWAYS strictly enforces live `policy.maxRounds` (an older
 *    confirm-mode Continue budget never overrides pause mode).
 *  - `confirm`:
 *      * No Continue grant (`budgetRounds === null`): uses live `policy.maxRounds`.
 *      * Config `maxRounds` was LOWERED below the limit active when Continue was
 *        clicked (`budgetPolicyMaxRounds !== null && policy.maxRounds < budgetPolicyMaxRounds`):
 *        immediately adopts the tighter live `policy.maxRounds` (without erasing
 *        `completedRounds` or auto-approving held rows).
 *      * Config `maxRounds` is unchanged or RAISED: adopts
 *        `Math.max(policy.maxRounds, budgetRounds)`, preserving an active
 *        Continue (+N) window when unchanged and immediately relaxing to the
 *        new higher limit when raised.
 */
export function resolveEffectiveBotRoundBudget(
  bucket: Pick<BotRoundBucketSnapshot, 'budgetRounds' | 'budgetPolicyMaxRounds'>,
  policy: ResolvedBotRoundPolicy,
): number {
  if (policy.mode === 'pause') return policy.maxRounds;
  if (bucket.budgetRounds === null) return policy.maxRounds;
  if (bucket.budgetPolicyMaxRounds !== null && policy.maxRounds < bucket.budgetPolicyMaxRounds) {
    return policy.maxRounds;
  }
  return Math.max(policy.maxRounds, bucket.budgetRounds);
}

/** Process-local active delivery fence keyed by `${dbPath}\0${appId}\0${nonce}\0${messageId}` -> claimToken. */
const activeDeliveryTokensByKey = new Map<string, string>();
let cachedSelfProcessIdentity: string | null | undefined;

function readSelfProcessIdentityCached(): string | null {
  if (cachedSelfProcessIdentity !== undefined) return cachedSelfProcessIdentity;
  try {
    cachedSelfProcessIdentity = readAttestedProcessStartIdentity(process.pid) ?? null;
  } catch {
    cachedSelfProcessIdentity = null;
  }
  return cachedSelfProcessIdentity;
}

function parseOwnerPid(ownerId: string | null | undefined): number | null {
  if (!ownerId) return null;
  const m = OWNER_PID_RE.exec(ownerId);
  if (!m) return null;
  const pid = Number(m[1]);
  return Number.isSafeInteger(pid) && pid > 1 ? pid : null;
}

function safeToken(raw: string | undefined | null, fallback = '-'): string {
  const trimmed = (raw ?? '').trim();
  return trimmed && SAFE_TOKEN.test(trimmed) ? trimmed : fallback;
}

function deferredInFlightNonce(topicKey: string, peerKey: string): string {
  return `deferred:${topicKey}:${peerKey}`;
}

function confirmOverflowNonce(topicKey: string, peerKey: string): string {
  return `overflow:${topicKey}:${peerKey}`;
}

/**
 * Canonical topic isolation key within a chat.
 *  - Native topic / thread reply: exact `om_...` root message id
 *  - Regular group top-level (chat-scope): `chat:<chatId>` (isolated from all topics)
 */
export function botRoundTopicKey(chatId: string, rootId: string | undefined | null): string {
  const trimmed = (rootId ?? '').trim();
  if (trimmed.startsWith('om_') && SAFE_TOKEN.test(trimmed)) return trimmed;
  return `chat:${safeToken(chatId)}`;
}

export type PendingCardDeliveryState = 'none' | 'pending' | 'sending' | 'sent' | 'coalesced';
export type PauseNoticeDeliveryState = 'none' | 'pending' | 'sending' | 'sent';
export type BotRoundTurnLiveness = 'active' | 'terminated' | 'unknown';
export type BotRoundHoldOverflowReason = 'queue_full' | 'payload_too_large';

function normalizeTurnLiveness(value: boolean | BotRoundTurnLiveness | undefined): BotRoundTurnLiveness {
  if (value === true || value === 'active') return 'active';
  if (value === 'terminated') return 'terminated';
  return 'unknown';
}

export interface BotRoundBucketSnapshot {
  appId: string;
  chatId: string;
  topicKey: string;
  peerKey: string;
  /** Resolved co-hosted sibling Lark app_id for `peerKey`, when known (null for external/unresolved bots). */
  peerAppId: string | null;
  completedRounds: number;
  budgetRounds: number | null;
  /** The configured `policy.maxRounds` active when `budgetRounds` was granted by Continue (null when unextended or legacy). */
  budgetPolicyMaxRounds: number | null;
  exemptUntilHuman: boolean;
  stoppedUntilHuman: boolean;
  pauseNoticeSent: boolean;
  pauseNoticeState: PauseNoticeDeliveryState;
  pauseNoticeOwner: string | null;
  pauseNoticeToken: string | null;
  pauseNoticeClaimedAt: number | null;
  pauseNoticeTargetMessageId: string | null;
  pauseNoticeReplyInThread: boolean;
  pauseNoticePeerName: string | null;
  pauseNoticeLimit: number | null;
  pauseSeq: number;
  pendingNonce: string | null;
  pendingCardMessageId: string | null;
  pendingCreatedAt: number | null;
  pendingMaxRounds: number | null;
  pendingPeerName: string | null;
  pendingCoalesced: boolean;
  pendingCardState: PendingCardDeliveryState;
  pendingCardOwner: string | null;
  pendingCardClaimedAt: number | null;
  pendingCardTargetMessageId: string | null;
  pendingCardReplyInThread: boolean;
  humanResetAt: number;
  humanResetSeq: number;
  updatedAt: number;
}

export type EvaluateInboundBotTriggerResult =
  | {
      decision: 'allow';
      reason: 'unlimited' | 'already_admitted' | 'exempt' | 'within_budget';
      topicKey: string;
      completedRounds: number;
      budgetRounds: number | null;
    }
  | {
      decision: 'defer_in_flight';
      topicKey: string;
      peerKey: string;
      inFlightCycleKey: string;
      completedRounds: number;
      inFlightRounds: number;
      budgetRounds: number;
      heldCount: number;
      overflow: boolean;
      overflowReason?: BotRoundHoldOverflowReason;
      duplicate: boolean;
    }
  | {
      decision: 'confirm_new';
      topicKey: string;
      peerKey: string;
      nonce: string;
      targetMessageId: string;
      replyInThread: boolean;
      peerName?: string;
      completedRounds: number;
      budgetRounds: number;
      continueStep: number;
      heldCount: number;
      overflow?: boolean;
      overflowReason?: BotRoundHoldOverflowReason;
      /** True when another local bot has an active confirmed-sent card on the same topic within the coalesce window. */
      coalescedWithLocalPeerCard: boolean;
    }
  | {
      decision: 'confirm_held';
      topicKey: string;
      peerKey: string;
      nonce: string;
      completedRounds: number;
      budgetRounds: number;
      heldCount: number;
      overflow: boolean;
      overflowReason?: BotRoundHoldOverflowReason;
      duplicate: boolean;
    }
  | {
      decision: 'reject_unpersisted';
      reason: BotRoundHoldOverflowReason;
      stage: 'confirm' | 'in_flight';
      topicKey: string;
      completedRounds: number;
      budgetRounds: number;
      heldCount: number;
    }
  | {
      decision: 'reject_unidentified';
      reason: 'unidentified_sender';
      topicKey: string;
      completedRounds: number;
    }
  | {
      decision: 'drop_stale_replay';
      reason: 'human_reset';
      topicKey: string;
      completedRounds: number;
    }
  | {
      decision: 'ingress_gap_suppressed';
      reason: 'in_flight_budget_reserved' | 'confirm_limit_reached' | 'pause_limit_reached';
      topicKey: string;
      completedRounds: number;
      budgetRounds: number;
    }
  | {
      decision: 'pause';
      topicKey: string;
      peerKey: string;
      completedRounds: number;
      budgetRounds: number;
      sendPauseNotice: boolean;
      pauseSeq: number;
      pauseNoticeOwner?: string;
      pauseNoticeToken?: string;
      targetMessageId: string;
      replyInThread: boolean;
      peerName?: string;
    }
  | {
      decision: 'drop_stopped';
      topicKey: string;
      completedRounds: number;
    };

export type BotRoundConfirmAction = 'continue' | 'exempt' | 'stop';

export interface ApprovedHeldMessageMeta {
  appId: string;
  nonce: string;
  messageId: string;
  chatId: string;
  topicKey: string;
  peerKey: string;
  heldAt: number;
  heldSeq: number;
  approvedAt: number | null;
  approvedByUnionId: string | null;
  approvedAction: BotRoundConfirmAction | null;
  /** True when approved directly on this bot's own card or promoted from local in-flight backpressure. */
  isLocalApproval: boolean;
  payload: unknown;
}

export interface LeasedApprovedHeldMessage {
  nonce: string;
  messageId: string;
  claimToken: string;
  payload: unknown;
  meta: ApprovedHeldMessageMeta;
}

export type ApprovedHeldMessageDecision = 'allow' | 'drop' | 'drop_and_revert_grant' | 'defer';

export interface PairHumanResetRecord {
  sourceAppId: string;
  targetAppId: string;
  chatId: string;
  topicKey: string;
  humanUnionId: string | null;
  resetAt: number;
  resetSeq: number;
}

export interface OwnerLivenessOptions {
  /** Optional deterministic liveness predicate for tests (returns true while owner is alive). */
  isOwnerAlive?: (ownerId: string, pid: number | null) => boolean;
}

export interface LeaseApprovedHeldOptions extends OwnerLivenessOptions {
  now?: number;
  ownerId?: string;
  leaseMs?: number;
  /** Maximum rows to lease in this call (recovery loops pass `1` to avoid batch expiry). */
  limit?: number;
  /** Row keys (`${nonce}\0${messageId}`) to skip in this pass (e.g., failed earlier in same loop). */
  excludeKeys?: ReadonlySet<string>;
  /**
   * Optional live policy/auth re-validator called inside the atomic SQLite lease
   * transaction for each non-expired, non-stopped, non-reset `approved = 1` row.
   */
  evaluateRow?: (meta: ApprovedHeldMessageMeta) => ApprovedHeldMessageDecision;
  /**
   * Optional receiver-side live authorization check for co-hosted pair human resets
   * recorded by a sibling bot while this receiver was offline.
   */
  isPairResetAuthorized?: (reset: PairHumanResetRecord) => boolean;
}

export interface CoHostedPeerPolicy {
  appId: string;
  mode: ResolvedBotRoundPolicy['mode'];
  maxRounds: number;
}

export type ResolveBotRoundConfirmResult =
  | {
      ok: true;
      action: BotRoundConfirmAction;
      completedRounds: number;
      newBudget?: number;
      continueStep?: number;
      peerName?: string;
      /** Nonce owning durably approved local held rows (`approved = 1`, `is_local_approval = 1`). */
      localNonce?: string;
      localHeldCount: number;
      /** Count of unapproved local excess rows preserved in FIFO order for subsequent confirmation. */
      localOverflowCount: number;
      /** Co-hosted peer buckets that have approved held messages ready to be leased and replayed by their owning daemon. */
      peerReplayTargets?: Array<{ appId: string; nonce: string }>;
    }
  | {
      ok: false;
      reason: 'not_found' | 'nonce_mismatch' | 'card_not_bound' | 'card_mismatch' | 'expired' | 'policy_changed';
    };

export interface RecordEffectiveReplyResult {
  recorded: boolean;
  reason: 'recorded' | 'not_tracked' | 'already_recorded' | 'stale_before_human_reset';
  completedRounds?: number;
  chatId?: string;
  topicKey?: string;
  peerKey?: string;
  hasDeferredInFlight?: boolean;
}

export interface ReleaseAdmittedTurnResult {
  released: boolean;
  chatId?: string;
  topicKey?: string;
  peerKey?: string;
  hasDeferredInFlight: boolean;
}

export type PromoteDeferredInFlightResult =
  | { kind: 'none' | 'still_waiting' | 'held' | 'coalesced' }
  | { kind: 'replay'; nonce: string; count: number }
  | {
      kind: 'confirm_card';
      chatId: string;
      topicKey: string;
      peerKey: string;
      nonce: string;
      targetMessageId: string;
      replyInThread: boolean;
      peerName?: string;
      completedRounds: number;
      budgetRounds: number;
      continueStep: number;
      heldCount: number;
    }
  | {
      kind: 'pause_notice';
      chatId: string;
      topicKey: string;
      peerKey: string;
      targetMessageId: string;
      replyInThread: boolean;
      peerName?: string;
      limit: number;
      pauseSeq: number;
      ownerId: string;
      pauseNoticeToken: string;
    };

export type PendingOutboundNotification =
  | {
      kind: 'confirm_card';
      chatId: string;
      topicKey: string;
      peerKey: string;
      nonce: string;
      targetMessageId: string;
      replyInThread: boolean;
      peerName?: string;
      completedRounds: number;
      budgetRounds: number;
      continueStep: number;
      heldCount: number;
    }
  | {
      kind: 'pause_notice';
      chatId: string;
      topicKey: string;
      peerKey: string;
      targetMessageId: string;
      replyInThread: boolean;
      peerName?: string;
      limit: number;
      pauseSeq: number;
      ownerId: string;
      pauseNoticeToken: string;
    };

export interface PauseNoticeFence {
  pauseSeq?: number;
  ownerId?: string;
  token?: string;
}

interface BucketRow {
  app_id: unknown;
  chat_id: unknown;
  topic_key: unknown;
  peer_key: unknown;
  peer_app_id?: unknown;
  completed_rounds: unknown;
  budget_rounds: unknown;
  budget_policy_max_rounds?: unknown;
  exempt_until_human: unknown;
  stopped_until_human: unknown;
  pause_notice_sent: unknown;
  pause_notice_state?: unknown;
  pause_notice_owner?: unknown;
  pause_notice_token?: unknown;
  pause_notice_claimed_at?: unknown;
  pause_notice_target_msg_id?: unknown;
  pause_notice_reply_in_thread?: unknown;
  pause_notice_peer_name?: unknown;
  pause_notice_limit?: unknown;
  pause_seq?: unknown;
  pending_nonce: unknown;
  pending_card_message_id: unknown;
  pending_created_at: unknown;
  pending_max_rounds: unknown;
  pending_peer_name: unknown;
  pending_coalesced?: unknown;
  pending_card_state?: unknown;
  pending_card_owner?: unknown;
  pending_card_claimed_at?: unknown;
  pending_card_target_msg_id?: unknown;
  pending_card_reply_in_thread?: unknown;
  human_reset_at: unknown;
  human_reset_seq?: unknown;
  updated_at: unknown;
}

function normalizePendingCardState(row: BucketRow): PendingCardDeliveryState {
  const raw = typeof row.pending_card_state === 'string' ? row.pending_card_state : '';
  if (raw === 'none' || raw === 'pending' || raw === 'sending' || raw === 'sent' || raw === 'coalesced') {
    return raw;
  }
  if (row.pending_nonce == null) return 'none';
  if (Number(row.pending_coalesced) === 1) return 'coalesced';
  if (row.pending_card_message_id != null) return 'sent';
  return 'pending';
}

function normalizePauseNoticeState(row: BucketRow): PauseNoticeDeliveryState {
  const raw = typeof row.pause_notice_state === 'string' ? row.pause_notice_state : '';
  if (raw === 'none' || raw === 'pending' || raw === 'sending' || raw === 'sent') {
    return raw;
  }
  if (Number(row.stopped_until_human) !== 1) return 'none';
  return Number(row.pause_notice_sent) === 1 ? 'sent' : 'pending';
}

function rowToBucket(row: BucketRow): BotRoundBucketSnapshot {
  const pendingCardState = normalizePendingCardState(row);
  const pauseNoticeState = normalizePauseNoticeState(row);
  return {
    appId: String(row.app_id),
    chatId: String(row.chat_id),
    topicKey: String(row.topic_key),
    peerKey: String(row.peer_key),
    peerAppId: row.peer_app_id == null ? null : String(row.peer_app_id),
    completedRounds: Number(row.completed_rounds) || 0,
    budgetRounds: row.budget_rounds == null ? null : Number(row.budget_rounds),
    budgetPolicyMaxRounds: row.budget_policy_max_rounds == null ? null : Number(row.budget_policy_max_rounds),
    exemptUntilHuman: Number(row.exempt_until_human) === 1,
    stoppedUntilHuman: Number(row.stopped_until_human) === 1,
    pauseNoticeSent: pauseNoticeState === 'sent' || Number(row.pause_notice_sent) === 1,
    pauseNoticeState,
    pauseNoticeOwner: row.pause_notice_owner == null ? null : String(row.pause_notice_owner),
    pauseNoticeToken: row.pause_notice_token == null ? null : String(row.pause_notice_token),
    pauseNoticeClaimedAt: row.pause_notice_claimed_at == null ? null : Number(row.pause_notice_claimed_at),
    pauseNoticeTargetMessageId: row.pause_notice_target_msg_id == null ? null : String(row.pause_notice_target_msg_id),
    pauseNoticeReplyInThread: row.pause_notice_reply_in_thread == null ? true : Number(row.pause_notice_reply_in_thread) !== 0,
    pauseNoticePeerName: row.pause_notice_peer_name == null ? null : String(row.pause_notice_peer_name),
    pauseNoticeLimit: row.pause_notice_limit == null ? null : Number(row.pause_notice_limit),
    pauseSeq: Number(row.pause_seq) || 0,
    pendingNonce: row.pending_nonce == null ? null : String(row.pending_nonce),
    pendingCardMessageId: row.pending_card_message_id == null ? null : String(row.pending_card_message_id),
    pendingCreatedAt: row.pending_created_at == null ? null : Number(row.pending_created_at),
    pendingMaxRounds: row.pending_max_rounds == null ? null : Number(row.pending_max_rounds),
    pendingPeerName: row.pending_peer_name == null ? null : String(row.pending_peer_name),
    pendingCoalesced: pendingCardState === 'coalesced' || Number(row.pending_coalesced) === 1,
    pendingCardState,
    pendingCardOwner: row.pending_card_owner == null ? null : String(row.pending_card_owner),
    pendingCardClaimedAt: row.pending_card_claimed_at == null ? null : Number(row.pending_card_claimed_at),
    pendingCardTargetMessageId: row.pending_card_target_msg_id == null ? null : String(row.pending_card_target_msg_id),
    pendingCardReplyInThread: row.pending_card_reply_in_thread == null ? true : Number(row.pending_card_reply_in_thread) !== 0,
    humanResetAt: Number(row.human_reset_at) || 0,
    humanResetSeq: Number(row.human_reset_seq) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

function serializeHeldPayload(payload: unknown): string | null {
  if (payload === undefined) return null;
  try {
    const raw = JSON.stringify(payload);
    if (typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > BOT_ROUND_MAX_HELD_PAYLOAD_BYTES) {
      return null;
    }
    return raw;
  } catch {
    return null;
  }
}

function isBeforeHumanReset(itemSeq: number, itemAt: number, bucket: BotRoundBucketSnapshot): boolean {
  if (bucket.humanResetSeq > 0) {
    if (itemSeq > 0) return itemSeq < bucket.humanResetSeq;
    return true;
  }
  return itemAt < bucket.humanResetAt;
}

export class BotRoundGuardStore {
  private readonly statements = new Map<string, StatementLike>();
  private readonly ownedIds = new Set<string>();
  private lastPruneAt = 0;

  private constructor(
    private readonly db: DatabaseSyncLike,
    private readonly dbPath: string,
  ) {}

  static open(dataDir: string): BotRoundGuardStore {
    const path = join(dataDir, BOT_ROUND_GUARD_DB_FILENAME);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const db = openDatabaseSyncOrThrow(path);
    try {
      db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      db.exec('BEGIN IMMEDIATE;');
      db.exec(`
        CREATE TABLE IF NOT EXISTS bot_round_tx_seq (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          last_seq INTEGER NOT NULL DEFAULT 0
        );
        INSERT OR IGNORE INTO bot_round_tx_seq (id, last_seq) VALUES (1, 0);

        CREATE TABLE IF NOT EXISTS bot_round_owners (
          owner_id TEXT PRIMARY KEY,
          pid INTEGER NOT NULL,
          process_identity TEXT,
          started_at INTEGER NOT NULL,
          heartbeat_at INTEGER NOT NULL,
          closed_at INTEGER
        ) WITHOUT ROWID;

        CREATE TABLE IF NOT EXISTS bot_round_pair_human_resets (
          source_app_id TEXT NOT NULL,
          target_app_id TEXT NOT NULL,
          chat_id TEXT NOT NULL,
          topic_key TEXT NOT NULL,
          human_union_id_key TEXT NOT NULL,
          human_union_id TEXT,
          reset_at INTEGER NOT NULL,
          reset_seq INTEGER NOT NULL,
          PRIMARY KEY (source_app_id, target_app_id, chat_id, topic_key, human_union_id_key)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS idx_bot_round_pair_resets_target
          ON bot_round_pair_human_resets (target_app_id, chat_id, topic_key);

        CREATE TABLE IF NOT EXISTS bot_round_peer_links (
          app_id TEXT NOT NULL,
          sender_open_id TEXT NOT NULL,
          sender_app_id TEXT NOT NULL,
          sender_union_id TEXT,
          conflict INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (app_id, sender_open_id)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS idx_bot_round_peer_links_app
          ON bot_round_peer_links (app_id, sender_app_id);

        CREATE TABLE IF NOT EXISTS bot_round_buckets (
          app_id TEXT NOT NULL,
          chat_id TEXT NOT NULL,
          topic_key TEXT NOT NULL,
          peer_key TEXT NOT NULL,
          peer_app_id TEXT,
          completed_rounds INTEGER NOT NULL DEFAULT 0,
          budget_rounds INTEGER,
          budget_policy_max_rounds INTEGER,
          exempt_until_human INTEGER NOT NULL DEFAULT 0,
          stopped_until_human INTEGER NOT NULL DEFAULT 0,
          pause_notice_sent INTEGER NOT NULL DEFAULT 0,
          pause_notice_state TEXT NOT NULL DEFAULT 'none',
          pause_notice_owner TEXT,
          pause_notice_token TEXT,
          pause_notice_claimed_at INTEGER,
          pause_notice_target_msg_id TEXT,
          pause_notice_reply_in_thread INTEGER NOT NULL DEFAULT 1,
          pause_notice_peer_name TEXT,
          pause_notice_limit INTEGER,
          pause_seq INTEGER NOT NULL DEFAULT 0,
          pending_nonce TEXT,
          pending_card_message_id TEXT,
          pending_created_at INTEGER,
          pending_max_rounds INTEGER,
          pending_peer_name TEXT,
          pending_coalesced INTEGER NOT NULL DEFAULT 0,
          pending_card_state TEXT NOT NULL DEFAULT 'none',
          pending_card_owner TEXT,
          pending_card_claimed_at INTEGER,
          pending_card_target_msg_id TEXT,
          pending_card_reply_in_thread INTEGER NOT NULL DEFAULT 1,
          human_reset_at INTEGER NOT NULL DEFAULT 0,
          human_reset_seq INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (app_id, chat_id, topic_key, peer_key)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS idx_bot_round_buckets_topic
          ON bot_round_buckets (app_id, chat_id, topic_key);
        CREATE INDEX IF NOT EXISTS idx_bot_round_buckets_chat_topic_pending
          ON bot_round_buckets (chat_id, topic_key, pending_created_at);

        CREATE TABLE IF NOT EXISTS bot_round_admitted_turns (
          app_id TEXT NOT NULL,
          trigger_message_id TEXT NOT NULL,
          chat_id TEXT NOT NULL,
          topic_key TEXT NOT NULL,
          peer_key TEXT NOT NULL,
          admitted_at INTEGER NOT NULL,
          admitted_seq INTEGER NOT NULL DEFAULT 0,
          state TEXT NOT NULL DEFAULT 'in_flight',
          settled_at INTEGER,
          owner_id TEXT,
          heartbeat_at INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (app_id, trigger_message_id)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS idx_bot_round_admitted_at
          ON bot_round_admitted_turns (admitted_at);

        CREATE TABLE IF NOT EXISTS bot_round_completed_turns (
          app_id TEXT NOT NULL,
          trigger_message_id TEXT NOT NULL,
          chat_id TEXT NOT NULL,
          topic_key TEXT NOT NULL,
          peer_key TEXT NOT NULL,
          reply_message_id TEXT NOT NULL,
          completed_at INTEGER NOT NULL,
          PRIMARY KEY (app_id, trigger_message_id)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS idx_bot_round_completed_at
          ON bot_round_completed_turns (completed_at);

        CREATE TABLE IF NOT EXISTS bot_round_held_messages (
          app_id TEXT NOT NULL,
          nonce TEXT NOT NULL,
          message_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          chat_id TEXT NOT NULL,
          topic_key TEXT NOT NULL,
          peer_key TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          held_at INTEGER NOT NULL,
          held_seq INTEGER NOT NULL DEFAULT 0,
          wait_kind TEXT NOT NULL DEFAULT 'confirm',
          reply_in_thread INTEGER NOT NULL DEFAULT 1,
          peer_name TEXT,
          approved INTEGER NOT NULL DEFAULT 0,
          approved_at INTEGER,
          approved_by_union_id TEXT,
          approved_action TEXT,
          peer_prior_budget INTEGER,
          peer_prior_policy_max_rounds INTEGER,
          peer_prior_exempt INTEGER,
          is_local_approval INTEGER NOT NULL DEFAULT 0,
          claim_token TEXT,
          claimed_at INTEGER,
          claim_owner TEXT,
          PRIMARY KEY (app_id, nonce, message_id)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS idx_bot_round_held_topic
          ON bot_round_held_messages (app_id, chat_id, topic_key);

        CREATE TABLE IF NOT EXISTS bot_round_replay_watermarks (
          app_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          chat_id TEXT NOT NULL,
          topic_key TEXT NOT NULL,
          peer_key TEXT NOT NULL,
          held_at INTEGER NOT NULL,
          held_seq INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (app_id, message_id)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS idx_bot_round_replay_watermarks_updated
          ON bot_round_replay_watermarks (updated_at);

        CREATE TABLE IF NOT EXISTS bot_round_reject_notices (
          app_id TEXT NOT NULL,
          chat_id TEXT NOT NULL,
          topic_key TEXT NOT NULL,
          peer_key TEXT NOT NULL,
          notice_key TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'sending',
          owner_id TEXT,
          token TEXT,
          claimed_at INTEGER NOT NULL,
          sent_at INTEGER,
          PRIMARY KEY (app_id, chat_id, topic_key, peer_key, notice_key)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS idx_bot_round_reject_notices_claimed
          ON bot_round_reject_notices (claimed_at);
      `);
      // Idempotent additive migrations for pre-existing local SQLite stores.
      const migrations = [
        'ALTER TABLE bot_round_buckets ADD COLUMN pending_coalesced INTEGER NOT NULL DEFAULT 0;',
        'ALTER TABLE bot_round_buckets ADD COLUMN peer_app_id TEXT;',
        'ALTER TABLE bot_round_buckets ADD COLUMN budget_policy_max_rounds INTEGER;',
        'ALTER TABLE bot_round_buckets ADD COLUMN human_reset_seq INTEGER NOT NULL DEFAULT 0;',
        "ALTER TABLE bot_round_buckets ADD COLUMN pending_card_state TEXT NOT NULL DEFAULT 'none';",
        'ALTER TABLE bot_round_buckets ADD COLUMN pending_card_owner TEXT;',
        'ALTER TABLE bot_round_buckets ADD COLUMN pending_card_claimed_at INTEGER;',
        'ALTER TABLE bot_round_buckets ADD COLUMN pending_card_target_msg_id TEXT;',
        'ALTER TABLE bot_round_buckets ADD COLUMN pending_card_reply_in_thread INTEGER NOT NULL DEFAULT 1;',
        "ALTER TABLE bot_round_buckets ADD COLUMN pause_notice_state TEXT NOT NULL DEFAULT 'none';",
        'ALTER TABLE bot_round_buckets ADD COLUMN pause_notice_owner TEXT;',
        'ALTER TABLE bot_round_buckets ADD COLUMN pause_notice_token TEXT;',
        'ALTER TABLE bot_round_buckets ADD COLUMN pause_notice_claimed_at INTEGER;',
        'ALTER TABLE bot_round_buckets ADD COLUMN pause_notice_target_msg_id TEXT;',
        'ALTER TABLE bot_round_buckets ADD COLUMN pause_notice_reply_in_thread INTEGER NOT NULL DEFAULT 1;',
        'ALTER TABLE bot_round_buckets ADD COLUMN pause_notice_peer_name TEXT;',
        'ALTER TABLE bot_round_buckets ADD COLUMN pause_notice_limit INTEGER;',
        'ALTER TABLE bot_round_buckets ADD COLUMN pause_seq INTEGER NOT NULL DEFAULT 0;',
        'ALTER TABLE bot_round_admitted_turns ADD COLUMN admitted_seq INTEGER NOT NULL DEFAULT 0;',
        "ALTER TABLE bot_round_admitted_turns ADD COLUMN state TEXT NOT NULL DEFAULT 'in_flight';",
        'ALTER TABLE bot_round_admitted_turns ADD COLUMN settled_at INTEGER;',
        'ALTER TABLE bot_round_admitted_turns ADD COLUMN owner_id TEXT;',
        'ALTER TABLE bot_round_admitted_turns ADD COLUMN heartbeat_at INTEGER NOT NULL DEFAULT 0;',
        'ALTER TABLE bot_round_held_messages ADD COLUMN approved INTEGER NOT NULL DEFAULT 0;',
        'ALTER TABLE bot_round_held_messages ADD COLUMN approved_at INTEGER;',
        'ALTER TABLE bot_round_held_messages ADD COLUMN approved_by_union_id TEXT;',
        'ALTER TABLE bot_round_held_messages ADD COLUMN approved_action TEXT;',
        'ALTER TABLE bot_round_held_messages ADD COLUMN peer_prior_budget INTEGER;',
        'ALTER TABLE bot_round_held_messages ADD COLUMN peer_prior_policy_max_rounds INTEGER;',
        'ALTER TABLE bot_round_held_messages ADD COLUMN peer_prior_exempt INTEGER;',
        'ALTER TABLE bot_round_held_messages ADD COLUMN held_seq INTEGER NOT NULL DEFAULT 0;',
        "ALTER TABLE bot_round_held_messages ADD COLUMN wait_kind TEXT NOT NULL DEFAULT 'confirm';",
        'ALTER TABLE bot_round_held_messages ADD COLUMN reply_in_thread INTEGER NOT NULL DEFAULT 1;',
        'ALTER TABLE bot_round_held_messages ADD COLUMN peer_name TEXT;',
        'ALTER TABLE bot_round_held_messages ADD COLUMN is_local_approval INTEGER NOT NULL DEFAULT 0;',
        'ALTER TABLE bot_round_held_messages ADD COLUMN claim_token TEXT;',
        'ALTER TABLE bot_round_held_messages ADD COLUMN claimed_at INTEGER;',
        'ALTER TABLE bot_round_held_messages ADD COLUMN claim_owner TEXT;',
      ];
      for (const sql of migrations) {
        try { db.exec(sql); } catch { /* already present */ }
      }
      // Backfill state columns for rows created by earlier schema versions.
      db.exec(`
        UPDATE bot_round_buckets
        SET pending_card_state = CASE
          WHEN pending_coalesced = 1 THEN 'coalesced'
          WHEN pending_card_message_id IS NOT NULL THEN 'sent'
          ELSE 'pending'
        END
        WHERE pending_nonce IS NOT NULL AND pending_card_state = 'none';

        UPDATE bot_round_buckets
        SET pause_notice_state = CASE
          WHEN pause_notice_sent = 1 THEN 'sent'
          ELSE 'pending'
        END
        WHERE stopped_until_human = 1 AND pause_notice_state = 'none';

        UPDATE bot_round_admitted_turns
        SET state = 'completed'
        WHERE state = 'in_flight'
          AND EXISTS (
            SELECT 1 FROM bot_round_completed_turns c
            WHERE c.app_id = bot_round_admitted_turns.app_id
              AND c.trigger_message_id = bot_round_admitted_turns.trigger_message_id
          );

        UPDATE bot_round_admitted_turns
        SET heartbeat_at = admitted_at
        WHERE heartbeat_at = 0;

        INSERT OR IGNORE INTO bot_round_replay_watermarks (
          app_id, message_id, chat_id, topic_key, peer_key, held_at, held_seq, updated_at
        )
        SELECT app_id, message_id, chat_id, topic_key, peer_key, held_at, held_seq, held_at
        FROM bot_round_held_messages;

        CREATE INDEX IF NOT EXISTS idx_bot_round_buckets_pair_pending
          ON bot_round_buckets (app_id, chat_id, topic_key, peer_app_id, pending_created_at);
        CREATE INDEX IF NOT EXISTS idx_bot_round_admitted_bucket_state
          ON bot_round_admitted_turns (app_id, chat_id, topic_key, peer_key, state);
      `);
      db.exec('COMMIT;');
      return new BotRoundGuardStore(db, path);
    } catch (error) {
      try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
      try { db.close(); } catch { /* ignore */ }
      throw error;
    }
  }

  close(): void {
    // Graceful shutdown: mark all owners registered through this store instance as
    // cleanly closed so restarts can reclaim immediately without waiting for TTL.
    if (this.ownedIds.size > 0) {
      try {
        const now = Date.now();
        this.withWriteTransaction(() => {
          for (const id of this.ownedIds) {
            this.stmt('UPDATE bot_round_owners SET closed_at = COALESCE(closed_at, ?) WHERE owner_id = ?')
              .run(now, id);
          }
        });
      } catch { /* ignore if already closed or busy */ }
      this.ownedIds.clear();
    }
    this.statements.clear();
    this.db.close();
  }

  /** Explicitly mark an owner closed (used on graceful shutdown or deterministic tests). */
  markOwnerClosed(ownerId: string, now = Date.now()): void {
    this.withWriteTransaction(() => {
      this.stmt('UPDATE bot_round_owners SET closed_at = COALESCE(closed_at, ?) WHERE owner_id = ?')
        .run(now, ownerId);
    });
    this.ownedIds.delete(ownerId);
  }

  private deliveryKey(appId: string, nonce: string, messageId: string): string {
    return `${this.dbPath}\0${appId}\0${nonce}\0${messageId}`;
  }

  /** Record that THIS process is actively awaiting delivery of a leased approved row. */
  beginApprovedDelivery(appId: string, nonce: string, messageId: string, claimToken: string): void {
    activeDeliveryTokensByKey.set(this.deliveryKey(safeToken(appId), nonce, messageId), claimToken);
  }

  /** Clear the active delivery fence after ACK or release completes. */
  endApprovedDelivery(appId: string, nonce: string, messageId: string, claimToken: string): void {
    const key = this.deliveryKey(safeToken(appId), nonce, messageId);
    if (activeDeliveryTokensByKey.get(key) === claimToken) {
      activeDeliveryTokensByKey.delete(key);
    }
  }

  private registerOwner(ownerId: string, now: number): void {
    this.ownedIds.add(ownerId);
    const parsedPid = parseOwnerPid(ownerId);
    const pid = parsedPid ?? (ownerId === DEFAULT_PROCESS_OWNER_ID ? process.pid : 0);
    const processIdentity = pid === process.pid ? readSelfProcessIdentityCached() : null;
    this.stmt(`
      INSERT INTO bot_round_owners (owner_id, pid, process_identity, started_at, heartbeat_at, closed_at)
      VALUES (?, ?, ?, ?, ?, NULL)
      ON CONFLICT (owner_id) DO UPDATE SET
        pid = CASE WHEN excluded.pid > 1 THEN excluded.pid ELSE bot_round_owners.pid END,
        process_identity = COALESCE(excluded.process_identity, bot_round_owners.process_identity),
        heartbeat_at = MAX(bot_round_owners.heartbeat_at, excluded.heartbeat_at),
        closed_at = NULL
    `).run(ownerId, pid, processIdentity, now, now);
  }

  /**
   * Fail-closed liveness check: returns `true` ONLY when `existingOwner` is
   * provably gone (graceful close `closed_at IS NOT NULL`, OS `ESRCH`, Linux
   * zombie, or verified PID reuse). A live owner is NEVER declared dead.
   */
  private isOwnerProvablyDead(existingOwner: string | null | undefined, opts?: OwnerLivenessOptions): boolean {
    if (!existingOwner) return true;
    const row = this.stmt(
      'SELECT pid, process_identity, closed_at FROM bot_round_owners WHERE owner_id = ?',
    ).get(existingOwner) as { pid?: unknown; process_identity?: unknown; closed_at?: unknown } | undefined;
    if (row && row.closed_at != null) return true;
    const storedPid = row ? Number(row.pid) : 0;
    const pid = storedPid > 1 ? storedPid : parseOwnerPid(existingOwner);
    if (opts?.isOwnerAlive) {
      return !opts.isOwnerAlive(existingOwner, pid);
    }
    if (pid && pid > 1) {
      if (!pidNotProvablyGone(pid)) return true;
      if (isLinuxZombie(pid)) return true;
      const recordedIdentity = typeof row?.process_identity === 'string' && row.process_identity
        ? row.process_identity
        : null;
      if (recordedIdentity) {
        try {
          const liveIdentity = readAttestedProcessStartIdentity(pid);
          if (liveIdentity && liveIdentity !== recordedIdentity) return true;
        } catch { /* fail closed: keep alive on probe error */ }
      }
      return false;
    }
    // Synthetic owner without OS PID and not marked closed: fail closed (treat as alive).
    return false;
  }

  private stmt(sql: string): StatementLike {
    let s = this.statements.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.statements.set(sql, s);
    }
    return s;
  }

  private withWriteTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK;'); } catch { /* ignore */ }
      throw error;
    }
  }

  private nextTxSeq(): number {
    this.stmt('UPDATE bot_round_tx_seq SET last_seq = last_seq + 1 WHERE id = 1').run();
    const row = this.stmt('SELECT last_seq FROM bot_round_tx_seq WHERE id = 1').get() as { last_seq?: unknown };
    return Number(row?.last_seq ?? 1);
  }

  private maybePruneHistory(now: number): void {
    if (now - this.lastPruneAt < 5 * 60_000) return;
    this.lastPruneAt = now;
    const cutoff = now - BOT_ROUND_HISTORY_RETENTION_MS;
    this.stmt("DELETE FROM bot_round_admitted_turns WHERE admitted_at < ? AND state != 'in_flight'").run(cutoff);
    this.stmt('DELETE FROM bot_round_completed_turns WHERE completed_at < ?').run(cutoff);
    this.stmt('DELETE FROM bot_round_pair_human_resets WHERE reset_at < ?').run(cutoff);
    const expiredHeldCutoff = now - BOT_ROUND_PENDING_TTL_MS;
    this.stmt('DELETE FROM bot_round_held_messages WHERE held_at < ?').run(expiredHeldCutoff);
    this.stmt('DELETE FROM bot_round_replay_watermarks WHERE updated_at < ?').run(cutoff);
    this.stmt('DELETE FROM bot_round_reject_notices WHERE claimed_at < ?').run(expiredHeldCutoff);
  }

  private readBucket(appId: string, chatId: string, topicKey: string, peerKey: string): BotRoundBucketSnapshot | undefined {
    const row = this.stmt(`
      SELECT * FROM bot_round_buckets
      WHERE app_id = ? AND chat_id = ? AND topic_key = ? AND peer_key = ?
    `).get(appId, chatId, topicKey, peerKey) as BucketRow | null | undefined;
    return row ? rowToBucket(row) : undefined;
  }

  private upsertBucket(bucket: BotRoundBucketSnapshot): void {
    this.stmt(`
      INSERT INTO bot_round_buckets (
        app_id, chat_id, topic_key, peer_key, peer_app_id,
        completed_rounds, budget_rounds, budget_policy_max_rounds,
        exempt_until_human, stopped_until_human,
        pause_notice_sent, pause_notice_state, pause_notice_owner, pause_notice_token, pause_notice_claimed_at,
        pause_notice_target_msg_id, pause_notice_reply_in_thread, pause_notice_peer_name,
        pause_notice_limit, pause_seq,
        pending_nonce, pending_card_message_id, pending_created_at,
        pending_max_rounds, pending_peer_name, pending_coalesced,
        pending_card_state, pending_card_owner, pending_card_claimed_at,
        pending_card_target_msg_id, pending_card_reply_in_thread,
        human_reset_at, human_reset_seq, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?,
        ?, ?, ?
      )
      ON CONFLICT (app_id, chat_id, topic_key, peer_key) DO UPDATE SET
        peer_app_id = excluded.peer_app_id,
        completed_rounds = excluded.completed_rounds,
        budget_rounds = excluded.budget_rounds,
        budget_policy_max_rounds = excluded.budget_policy_max_rounds,
        exempt_until_human = excluded.exempt_until_human,
        stopped_until_human = excluded.stopped_until_human,
        pause_notice_sent = excluded.pause_notice_sent,
        pause_notice_state = excluded.pause_notice_state,
        pause_notice_owner = excluded.pause_notice_owner,
        pause_notice_token = excluded.pause_notice_token,
        pause_notice_claimed_at = excluded.pause_notice_claimed_at,
        pause_notice_target_msg_id = excluded.pause_notice_target_msg_id,
        pause_notice_reply_in_thread = excluded.pause_notice_reply_in_thread,
        pause_notice_peer_name = excluded.pause_notice_peer_name,
        pause_notice_limit = excluded.pause_notice_limit,
        pause_seq = excluded.pause_seq,
        pending_nonce = excluded.pending_nonce,
        pending_card_message_id = excluded.pending_card_message_id,
        pending_created_at = excluded.pending_created_at,
        pending_max_rounds = excluded.pending_max_rounds,
        pending_peer_name = excluded.pending_peer_name,
        pending_coalesced = excluded.pending_coalesced,
        pending_card_state = excluded.pending_card_state,
        pending_card_owner = excluded.pending_card_owner,
        pending_card_claimed_at = excluded.pending_card_claimed_at,
        pending_card_target_msg_id = excluded.pending_card_target_msg_id,
        pending_card_reply_in_thread = excluded.pending_card_reply_in_thread,
        human_reset_at = excluded.human_reset_at,
        human_reset_seq = excluded.human_reset_seq,
        updated_at = excluded.updated_at
    `).run(
      bucket.appId,
      bucket.chatId,
      bucket.topicKey,
      bucket.peerKey,
      bucket.peerAppId,
      bucket.completedRounds,
      bucket.budgetRounds,
      bucket.budgetPolicyMaxRounds,
      bucket.exemptUntilHuman ? 1 : 0,
      bucket.stoppedUntilHuman ? 1 : 0,
      bucket.pauseNoticeSent ? 1 : 0,
      bucket.pauseNoticeState,
      bucket.pauseNoticeOwner,
      bucket.pauseNoticeToken,
      bucket.pauseNoticeClaimedAt,
      bucket.pauseNoticeTargetMessageId,
      bucket.pauseNoticeReplyInThread ? 1 : 0,
      bucket.pauseNoticePeerName,
      bucket.pauseNoticeLimit,
      bucket.pauseSeq,
      bucket.pendingNonce,
      bucket.pendingCardMessageId,
      bucket.pendingCreatedAt,
      bucket.pendingMaxRounds,
      bucket.pendingPeerName,
      bucket.pendingCoalesced ? 1 : 0,
      bucket.pendingCardState,
      bucket.pendingCardOwner,
      bucket.pendingCardClaimedAt,
      bucket.pendingCardTargetMessageId,
      bucket.pendingCardReplyInThread ? 1 : 0,
      bucket.humanResetAt,
      bucket.humanResetSeq,
      bucket.updatedAt,
    );
  }

  private emptyBucket(appId: string, chatId: string, topicKey: string, peerKey: string, now: number): BotRoundBucketSnapshot {
    return {
      appId,
      chatId,
      topicKey,
      peerKey,
      peerAppId: null,
      completedRounds: 0,
      budgetRounds: null,
      budgetPolicyMaxRounds: null,
      exemptUntilHuman: false,
      stoppedUntilHuman: false,
      pauseNoticeSent: false,
      pauseNoticeState: 'none',
      pauseNoticeOwner: null,
      pauseNoticeToken: null,
      pauseNoticeClaimedAt: null,
      pauseNoticeTargetMessageId: null,
      pauseNoticeReplyInThread: true,
      pauseNoticePeerName: null,
      pauseNoticeLimit: null,
      pauseSeq: 0,
      pendingNonce: null,
      pendingCardMessageId: null,
      pendingCreatedAt: null,
      pendingMaxRounds: null,
      pendingPeerName: null,
      pendingCoalesced: false,
      pendingCardState: 'none',
      pendingCardOwner: null,
      pendingCardClaimedAt: null,
      pendingCardTargetMessageId: null,
      pendingCardReplyInThread: true,
      humanResetAt: 0,
      humanResetSeq: 0,
      updatedAt: now,
    };
  }

  private clearPendingFields(bucket: BotRoundBucketSnapshot): void {
    bucket.pendingNonce = null;
    bucket.pendingCardMessageId = null;
    bucket.pendingCreatedAt = null;
    bucket.pendingMaxRounds = null;
    bucket.pendingPeerName = null;
    bucket.pendingCoalesced = false;
    bucket.pendingCardState = 'none';
    bucket.pendingCardOwner = null;
    bucket.pendingCardClaimedAt = null;
    bucket.pendingCardTargetMessageId = null;
    bucket.pendingCardReplyInThread = true;
  }

  private clearPendingOnBucket(appId: string, bucket: BotRoundBucketSnapshot): void {
    if (bucket.pendingNonce) {
      this.stmt('DELETE FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? AND approved = 0')
        .run(appId, bucket.pendingNonce);
    }
    this.clearPendingFields(bucket);
  }

  private clearPauseNoticeFields(bucket: BotRoundBucketSnapshot): void {
    bucket.pauseNoticeSent = false;
    bucket.pauseNoticeState = 'none';
    bucket.pauseNoticeOwner = null;
    bucket.pauseNoticeToken = null;
    bucket.pauseNoticeClaimedAt = null;
    bucket.pauseNoticeTargetMessageId = null;
    bucket.pauseNoticeReplyInThread = true;
    bucket.pauseNoticePeerName = null;
    bucket.pauseNoticeLimit = null;
  }

  private findActivePeerSentCard(
    resolvedPeerAppId: string | null,
    appId: string,
    chatId: string,
    topicKey: string,
    now: number,
  ): boolean {
    if (!resolvedPeerAppId || resolvedPeerAppId === appId) return false;
    const peerPending = this.stmt(`
      SELECT app_id FROM bot_round_buckets
      WHERE app_id = ? AND chat_id = ? AND topic_key = ?
        AND peer_app_id = ?
        AND pending_nonce IS NOT NULL
        AND pending_card_state = 'sent'
        AND pending_card_message_id IS NOT NULL
        AND pending_coalesced = 0
        AND pending_created_at IS NOT NULL
        AND pending_created_at > ?
      LIMIT 1
    `).get(resolvedPeerAppId, chatId, topicKey, appId, now - BOT_ROUND_DUAL_CARD_COALESCE_MS) as { app_id?: unknown } | undefined;
    return Boolean(peerPending);
  }

  private countActiveInFlight(
    appId: string,
    chatId: string,
    topicKey: string,
    peerKey: string,
    bucket: BotRoundBucketSnapshot,
    now: number,
    opts?: OwnerLivenessOptions & { isTurnActive?: (triggerMessageId: string) => boolean | BotRoundTurnLiveness },
  ): number {
    const rows = this.stmt(`
      SELECT trigger_message_id, admitted_at, admitted_seq, owner_id
      FROM bot_round_admitted_turns
      WHERE app_id = ? AND chat_id = ? AND topic_key = ? AND peer_key = ? AND state = 'in_flight'
    `).all(appId, chatId, topicKey, peerKey) as Array<{
      trigger_message_id?: unknown;
      admitted_at?: unknown;
      admitted_seq?: unknown;
      owner_id?: unknown;
    }>;

    let active = 0;
    for (const row of rows) {
      const triggerId = String(row.trigger_message_id ?? '');
      const admittedAt = Number(row.admitted_at) || 0;
      const admittedSeq = Number(row.admitted_seq) || 0;
      const rowOwnerId = typeof row.owner_id === 'string' && row.owner_id ? row.owner_id : null;
      const staleReset = isBeforeHumanReset(admittedSeq, admittedAt, bucket);
      const turnState = normalizeTurnLiveness(opts?.isTurnActive ? opts.isTurnActive(triggerId) : undefined);
      const ownerDead = this.isOwnerProvablyDead(rowOwnerId, opts);
      // Release ONLY when:
      //  1) retired by human reset, OR
      //  2) runtime probe provides POSITIVE terminal-without-reply evidence (`'terminated'`), OR
      //  3) owning process is provably dead AND no surviving restored session owns the turn.
      // Never treat mere absence from `activeSessions` (`false` / `'unknown'`) during
      // slow downloads, cold starts, queueing, or preprocessing as turn termination
      // while the owning daemon is still alive!
      const confirmedTerminated = turnState === 'terminated';
      const deadOwnerWithoutLiveTurn = ownerDead && turnState !== 'active';
      if (staleReset || confirmedTerminated || deadOwnerWithoutLiveTurn) {
        this.stmt(`
          UPDATE bot_round_admitted_turns
          SET state = 'released', settled_at = ?
          WHERE app_id = ? AND trigger_message_id = ? AND state = 'in_flight'
        `).run(now, appId, triggerId);
        continue;
      }
      active += 1;
    }
    return active;
  }

  /**
   * Record a receiver-scoped trusted identity link between a Feishu-stamped
   * `(senderOpenId, senderAppId)` pair (and optional `senderUnionId`) observed
   * on the same inbound event or verified via `bot-union-ids.json`.
   *
   * Strict conflict guard: if `senderOpenId` was previously linked to a different
   * `senderAppId`, OR `senderAppId` was previously linked to a different
   * `senderOpenId` on this same receiver `appId`, OR `senderUnionId` contradicts
   * a recorded union_id, marks the link conflicted and returns `false` so
   * ambiguous or conflicting identities are NEVER merged.
   */
  recordTrustedPeerLink(
    appId: string,
    senderOpenId: string,
    senderAppId: string,
    senderUnionId?: string,
    now = Date.now(),
  ): boolean {
    const a = safeToken(appId, '');
    const openId = safeToken(senderOpenId, '');
    const peerApp = safeToken(senderAppId, '');
    const unionId = typeof senderUnionId === 'string' && senderUnionId.trim() ? senderUnionId.trim() : null;
    if (!a || !openId.startsWith('ou_') || !peerApp.startsWith('cli_') || peerApp === a) {
      return false;
    }
    return this.withWriteTransaction(() => {
      const byOpen = this.stmt(
        'SELECT sender_app_id, sender_union_id, conflict FROM bot_round_peer_links WHERE app_id = ? AND sender_open_id = ?',
      ).get(a, openId) as { sender_app_id?: unknown; sender_union_id?: unknown; conflict?: unknown } | undefined;
      const byAppRows = this.stmt(
        'SELECT sender_open_id, sender_union_id, conflict FROM bot_round_peer_links WHERE app_id = ? AND sender_app_id = ?',
      ).all(a, peerApp) as Array<{ sender_open_id?: unknown; sender_union_id?: unknown; conflict?: unknown }>;

      const existingConflict = Number(byOpen?.conflict ?? 0) === 1
        || byAppRows.some(r => Number(r.conflict ?? 0) === 1);
      const openAppMismatch = Boolean(byOpen && String(byOpen.sender_app_id) !== peerApp);
      const appOpenMismatch = byAppRows.some(r => String(r.sender_open_id) !== openId);
      const existingUnion = typeof byOpen?.sender_union_id === 'string' && byOpen.sender_union_id
        ? byOpen.sender_union_id
        : (byAppRows.find(r => typeof r.sender_union_id === 'string' && r.sender_union_id)?.sender_union_id as string | undefined) ?? null;
      const unionMismatch = Boolean(unionId && existingUnion && unionId !== existingUnion);

      if (existingConflict || openAppMismatch || appOpenMismatch || unionMismatch) {
        if (byOpen) {
          this.stmt('UPDATE bot_round_peer_links SET conflict = 1, updated_at = ? WHERE app_id = ? AND sender_open_id = ?')
            .run(now, a, openId);
        }
        if (byAppRows.length > 0) {
          this.stmt('UPDATE bot_round_peer_links SET conflict = 1, updated_at = ? WHERE app_id = ? AND sender_app_id = ?')
            .run(now, a, peerApp);
        }
        return false;
      }

      const nextUnion = unionId ?? existingUnion;
      this.stmt(`
        INSERT INTO bot_round_peer_links (app_id, sender_open_id, sender_app_id, sender_union_id, conflict, updated_at)
        VALUES (?, ?, ?, ?, 0, ?)
        ON CONFLICT (app_id, sender_open_id) DO UPDATE SET
          sender_app_id = excluded.sender_app_id,
          sender_union_id = COALESCE(excluded.sender_union_id, bot_round_peer_links.sender_union_id),
          updated_at = excluded.updated_at
      `).run(a, openId, peerApp, nextUnion, now);
      return true;
    });
  }

  /**
   * Look up a unique, non-conflicted trusted `sender_app_id` previously bound
   * to `(appId, senderOpenId)`. Returns `undefined` when unknown, conflicted,
   * or contradicting `senderUnionId`.
   */
  lookupTrustedPeerAppId(
    appId: string,
    senderOpenId: string,
    senderUnionId?: string,
  ): string | undefined {
    const a = safeToken(appId, '');
    const openId = safeToken(senderOpenId, '');
    if (!a || !openId.startsWith('ou_')) return undefined;
    const row = this.stmt(
      'SELECT sender_app_id, sender_union_id, conflict FROM bot_round_peer_links WHERE app_id = ? AND sender_open_id = ?',
    ).get(a, openId) as { sender_app_id?: unknown; sender_union_id?: unknown; conflict?: unknown } | undefined;
    if (!row || Number(row.conflict ?? 0) === 1) return undefined;
    const peerApp = typeof row.sender_app_id === 'string' ? row.sender_app_id : '';
    if (!peerApp) return undefined;
    const cleanUnion = typeof senderUnionId === 'string' && senderUnionId.trim() ? senderUnionId.trim() : null;
    const recordedUnion = typeof row.sender_union_id === 'string' && row.sender_union_id ? row.sender_union_id : null;
    if (cleanUnion && recordedUnion && cleanUnion !== recordedUnion) return undefined;
    const siblings = this.stmt(
      'SELECT sender_open_id, conflict FROM bot_round_peer_links WHERE app_id = ? AND sender_app_id = ?',
    ).all(a, peerApp) as Array<{ sender_open_id?: unknown; conflict?: unknown }>;
    if (siblings.length !== 1 || Number(siblings[0]?.conflict ?? 0) === 1 || String(siblings[0]?.sender_open_id) !== openId) {
      return undefined;
    }
    return peerApp;
  }

  /**
   * Look up the unique, non-conflicted trusted `sender_open_id` previously bound
   * to `(appId, senderAppId)`. Used to protect pre-existing legacy `open_id`
   * buckets when an `app_id`-only event arrives in the same `(appId, chatId, topicKey)`.
   */
  lookupTrustedPeerOpenId(
    appId: string,
    senderAppId: string,
    senderUnionId?: string,
  ): string | undefined {
    const a = safeToken(appId, '');
    const peerApp = safeToken(senderAppId, '');
    if (!a || !peerApp.startsWith('cli_')) return undefined;
    const rows = this.stmt(
      'SELECT sender_open_id, sender_union_id, conflict FROM bot_round_peer_links WHERE app_id = ? AND sender_app_id = ?',
    ).all(a, peerApp) as Array<{ sender_open_id?: unknown; sender_union_id?: unknown; conflict?: unknown }>;
    if (rows.length !== 1) return undefined;
    const row = rows[0]!;
    if (Number(row.conflict ?? 0) === 1) return undefined;
    const cleanUnion = typeof senderUnionId === 'string' && senderUnionId.trim() ? senderUnionId.trim() : null;
    const recordedUnion = typeof row.sender_union_id === 'string' && row.sender_union_id ? row.sender_union_id : null;
    if (cleanUnion && recordedUnion && cleanUnion !== recordedUnion) return undefined;
    const openId = typeof row.sender_open_id === 'string' ? row.sender_open_id : '';
    return openId.startsWith('ou_') ? openId : undefined;
  }

  /**
   * Re-key or safely coalesce a pre-existing legacy bucket (`legacyPeerKey`) into
   * the canonical `peerKey` inside the exact same `(appId, chatId, topicKey)`
   * when both provably belong to the same sender bot and carry no conflicting
   * `peerAppId`. If the legacy bucket holds an active sent confirm card whose
   * Feishu button payload is still bound to `legacyPeerKey`, keeps using
   * `legacyPeerKey` so that live card remains actionable without breaking.
   */
  private resolveOrMigrateLegacyBucket(
    appId: string,
    chatId: string,
    topicKey: string,
    canonicalPeerKey: string,
    legacyPeerKey: string | undefined,
    resolvedPeerAppId: string | null,
    now: number,
  ): { effectivePeerKey: string; bucket: BotRoundBucketSnapshot } {
    const cleanLegacy = legacyPeerKey ? safeToken(legacyPeerKey, '') : '';
    const canonical = this.readBucket(appId, chatId, topicKey, canonicalPeerKey);
    if (!cleanLegacy || cleanLegacy === canonicalPeerKey) {
      return {
        effectivePeerKey: canonicalPeerKey,
        bucket: canonical ?? this.emptyBucket(appId, chatId, topicKey, canonicalPeerKey, now),
      };
    }
    const legacy = this.readBucket(appId, chatId, topicKey, cleanLegacy);
    if (!legacy) {
      return {
        effectivePeerKey: canonicalPeerKey,
        bucket: canonical ?? this.emptyBucket(appId, chatId, topicKey, canonicalPeerKey, now),
      };
    }
    // Never merge buckets with contradicting peerAppIds!
    if (legacy.peerAppId && resolvedPeerAppId && legacy.peerAppId !== resolvedPeerAppId) {
      return {
        effectivePeerKey: canonicalPeerKey,
        bucket: canonical ?? this.emptyBucket(appId, chatId, topicKey, canonicalPeerKey, now),
      };
    }
    // If legacy bucket already has an active pending confirm card whose Feishu
    // callback payload carries `peer_key = cleanLegacy`, keep using `cleanLegacy`
    // while that card is active so the human click still resolves cleanly.
    if (legacy.pendingNonce !== null) {
      return { effectivePeerKey: cleanLegacy, bucket: legacy };
    }

    const migrateQueuedNonce = (oldNonce: string, newNonce: string): void => {
      const rows = this.stmt(
        'SELECT * FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? ORDER BY seq ASC',
      ).all(appId, oldNonce) as Array<Record<string, unknown>>;
      if (rows.length === 0) return;
      const maxRow = this.stmt(
        'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM bot_round_held_messages WHERE app_id = ? AND nonce = ?',
      ).get(appId, newNonce) as { max_seq?: unknown } | undefined;
      let seq = Number(maxRow?.max_seq ?? 0);
      for (const r of rows) {
        const msgId = String(r.message_id ?? '');
        const exists = this.stmt(
          'SELECT 1 FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? AND message_id = ?',
        ).get(appId, newNonce, msgId);
        if (!exists) {
          seq += 1;
          this.stmt(`
            INSERT INTO bot_round_held_messages (
              app_id, nonce, message_id, seq, chat_id, topic_key, peer_key, payload_json,
              held_at, held_seq, wait_kind, reply_in_thread, peer_name,
              approved, approved_at, approved_by_union_id, approved_action,
              peer_prior_budget, peer_prior_exempt, is_local_approval,
              claim_token, claimed_at, claim_owner
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            appId, newNonce, msgId, seq, chatId, topicKey, canonicalPeerKey, r.payload_json,
            r.held_at, r.held_seq, r.wait_kind, r.reply_in_thread, r.peer_name,
            r.approved, r.approved_at, r.approved_by_union_id, r.approved_action,
            r.peer_prior_budget, r.peer_prior_exempt, r.is_local_approval,
            r.claim_token, r.claimed_at, r.claim_owner,
          );
        }
        this.stmt('DELETE FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? AND message_id = ?')
          .run(appId, oldNonce, msgId);
      }
    };

    // Re-point admitted turns, completed turns, and held messages in THIS (appId, chatId, topicKey) ONLY!
    this.stmt(`
      UPDATE bot_round_admitted_turns
      SET peer_key = ?
      WHERE app_id = ? AND chat_id = ? AND topic_key = ? AND peer_key = ?
    `).run(canonicalPeerKey, appId, chatId, topicKey, cleanLegacy);
    this.stmt(`
      UPDATE bot_round_completed_turns
      SET peer_key = ?
      WHERE app_id = ? AND chat_id = ? AND topic_key = ? AND peer_key = ?
    `).run(canonicalPeerKey, appId, chatId, topicKey, cleanLegacy);
    migrateQueuedNonce(deferredInFlightNonce(topicKey, cleanLegacy), deferredInFlightNonce(topicKey, canonicalPeerKey));
    migrateQueuedNonce(confirmOverflowNonce(topicKey, cleanLegacy), confirmOverflowNonce(topicKey, canonicalPeerKey));
    this.stmt(`
      UPDATE bot_round_held_messages
      SET peer_key = ?
      WHERE app_id = ? AND chat_id = ? AND topic_key = ? AND peer_key = ?
    `).run(canonicalPeerKey, appId, chatId, topicKey, cleanLegacy);
    this.stmt(`
      UPDATE bot_round_replay_watermarks
      SET peer_key = ?
      WHERE app_id = ? AND chat_id = ? AND topic_key = ? AND peer_key = ?
    `).run(canonicalPeerKey, appId, chatId, topicKey, cleanLegacy);
    this.stmt(`
      UPDATE OR IGNORE bot_round_reject_notices
      SET peer_key = ?
      WHERE app_id = ? AND chat_id = ? AND topic_key = ? AND peer_key = ?
    `).run(canonicalPeerKey, appId, chatId, topicKey, cleanLegacy);
    this.stmt(`
      DELETE FROM bot_round_reject_notices
      WHERE app_id = ? AND chat_id = ? AND topic_key = ? AND peer_key = ?
    `).run(appId, chatId, topicKey, cleanLegacy);

    const merged: BotRoundBucketSnapshot = canonical
      ? {
          ...canonical,
          peerAppId: canonical.peerAppId ?? legacy.peerAppId ?? resolvedPeerAppId,
          completedRounds: canonical.completedRounds + legacy.completedRounds,
          budgetRounds: canonical.budgetRounds !== null && legacy.budgetRounds !== null
            ? Math.min(canonical.budgetRounds, legacy.budgetRounds)
            : (canonical.budgetRounds ?? legacy.budgetRounds),
          budgetPolicyMaxRounds: canonical.budgetPolicyMaxRounds !== null && legacy.budgetPolicyMaxRounds !== null
            ? Math.min(canonical.budgetPolicyMaxRounds, legacy.budgetPolicyMaxRounds)
            : (canonical.budgetPolicyMaxRounds ?? legacy.budgetPolicyMaxRounds),
          exemptUntilHuman: canonical.exemptUntilHuman || legacy.exemptUntilHuman,
          stoppedUntilHuman: canonical.stoppedUntilHuman || legacy.stoppedUntilHuman,
          pauseSeq: Math.max(canonical.pauseSeq, legacy.pauseSeq),
          humanResetAt: Math.max(canonical.humanResetAt, legacy.humanResetAt),
          humanResetSeq: Math.max(canonical.humanResetSeq, legacy.humanResetSeq),
          updatedAt: now,
        }
      : {
          ...legacy,
          peerKey: canonicalPeerKey,
          peerAppId: legacy.peerAppId ?? resolvedPeerAppId,
          updatedAt: now,
        };
    this.upsertBucket(merged);
    this.stmt(
      'DELETE FROM bot_round_buckets WHERE app_id = ? AND chat_id = ? AND topic_key = ? AND peer_key = ?',
    ).run(appId, chatId, topicKey, cleanLegacy);
    return { effectivePeerKey: canonicalPeerKey, bucket: merged };
  }

  private holdMessageForNonce(
    appId: string,
    nonce: string,
    chatId: string,
    topicKey: string,
    peerKey: string,
    messageId: string,
    payload: unknown,
    now: number,
    opts?: { waitKind?: 'confirm' | 'in_flight' | 'confirm_overflow'; replyInThread?: boolean; peerName?: string },
  ): { heldCount: number; duplicate: boolean; overflow: boolean; overflowReason?: BotRoundHoldOverflowReason } {
    const waitKind = opts?.waitKind ?? 'confirm';
    const existing = this.stmt(
      'SELECT 1 FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? AND message_id = ?',
    ).get(appId, nonce, messageId);
    const countRow = this.stmt(
      'SELECT COUNT(*) AS cnt, COALESCE(MAX(seq), 0) AS max_seq FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? AND approved = 0',
    ).get(appId, nonce) as { cnt?: unknown; max_seq?: unknown } | undefined;
    const count = Number(countRow?.cnt ?? 0);
    if (existing) {
      return { heldCount: count, duplicate: true, overflow: false };
    }
    // Check permanent oversize/unserializable limit BEFORE recoverable queue-full
    // cap so permanently unpersistable payloads (>64 KiB) never enter a retry loop.
    const serialized = serializeHeldPayload(payload);
    if (serialized === null) {
      return { heldCount: count, duplicate: false, overflow: true, overflowReason: 'payload_too_large' };
    }
    if (count >= BOT_ROUND_MAX_HELD_MESSAGES) {
      return { heldCount: count, duplicate: false, overflow: true, overflowReason: 'queue_full' };
    }
    const nextSeq = Number(countRow?.max_seq ?? 0) + 1;
    const heldSeq = this.nextTxSeq();
    this.stmt(`
      INSERT INTO bot_round_held_messages (
        app_id, nonce, message_id, seq, chat_id, topic_key, peer_key, payload_json,
        held_at, held_seq, wait_kind, reply_in_thread, peer_name
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      appId,
      nonce,
      messageId,
      nextSeq,
      chatId,
      topicKey,
      peerKey,
      serialized,
      now,
      heldSeq,
      waitKind,
      opts?.replyInThread === false ? 0 : 1,
      opts?.peerName?.trim() || null,
    );
    this.recordReplayWatermark(appId, messageId, chatId, topicKey, peerKey, now, heldSeq, now);
    return { heldCount: count + 1, duplicate: false, overflow: false };
  }

  private recordReplayWatermark(
    appId: string,
    messageId: string,
    chatId: string,
    topicKey: string,
    peerKey: string,
    heldAt: number,
    heldSeq: number,
    now: number,
  ): void {
    this.stmt(`
      INSERT INTO bot_round_replay_watermarks (
        app_id, message_id, chat_id, topic_key, peer_key, held_at, held_seq, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (app_id, message_id) DO UPDATE SET
        chat_id = excluded.chat_id,
        topic_key = excluded.topic_key,
        peer_key = excluded.peer_key,
        held_at = CASE
          WHEN bot_round_replay_watermarks.held_seq > 0
            AND excluded.held_seq > 0
            AND bot_round_replay_watermarks.held_seq < excluded.held_seq
          THEN bot_round_replay_watermarks.held_at
          ELSE excluded.held_at
        END,
        held_seq = CASE
          WHEN bot_round_replay_watermarks.held_seq > 0
            AND excluded.held_seq > 0
            AND bot_round_replay_watermarks.held_seq < excluded.held_seq
          THEN bot_round_replay_watermarks.held_seq
          ELSE excluded.held_seq
        END,
        updated_at = excluded.updated_at
    `).run(appId, messageId, chatId, topicKey, peerKey, heldAt, heldSeq, now);
  }

  private readReplayWatermark(
    appId: string,
    messageId: string,
  ): { chatId: string; topicKey: string; peerKey: string; heldAt: number; heldSeq: number } | undefined {
    const row = this.stmt(`
      SELECT chat_id, topic_key, peer_key, held_at, held_seq
      FROM bot_round_replay_watermarks
      WHERE app_id = ? AND message_id = ?
    `).get(appId, messageId) as {
      chat_id?: unknown;
      topic_key?: unknown;
      peer_key?: unknown;
      held_at?: unknown;
      held_seq?: unknown;
    } | undefined;
    if (!row) return undefined;
    return {
      chatId: String(row.chat_id ?? ''),
      topicKey: String(row.topic_key ?? ''),
      peerKey: String(row.peer_key ?? ''),
      heldAt: Number(row.held_at) || 0,
      heldSeq: Number(row.held_seq) || 0,
    };
  }

  private countActiveInFlightReadOnly(
    appId: string,
    chatId: string,
    topicKey: string,
    peerKey: string,
    bucket: BotRoundBucketSnapshot,
    opts?: OwnerLivenessOptions & { isTurnActive?: (triggerMessageId: string) => boolean | BotRoundTurnLiveness },
  ): number {
    const rows = this.stmt(`
      SELECT trigger_message_id, admitted_at, admitted_seq, owner_id
      FROM bot_round_admitted_turns
      WHERE app_id = ? AND chat_id = ? AND topic_key = ? AND peer_key = ? AND state = 'in_flight'
    `).all(appId, chatId, topicKey, peerKey) as Array<{
      trigger_message_id?: unknown;
      admitted_at?: unknown;
      admitted_seq?: unknown;
      owner_id?: unknown;
    }>;

    let active = 0;
    for (const row of rows) {
      const triggerId = String(row.trigger_message_id ?? '');
      const admittedAt = Number(row.admitted_at) || 0;
      const admittedSeq = Number(row.admitted_seq) || 0;
      const rowOwnerId = typeof row.owner_id === 'string' && row.owner_id ? row.owner_id : null;
      const staleReset = isBeforeHumanReset(admittedSeq, admittedAt, bucket);
      const turnState = normalizeTurnLiveness(opts?.isTurnActive ? opts.isTurnActive(triggerId) : undefined);
      const ownerDead = this.isOwnerProvablyDead(rowOwnerId, opts);
      const confirmedTerminated = turnState === 'terminated';
      const deadOwnerWithoutLiveTurn = ownerDead && turnState !== 'active';
      if (staleReset || confirmedTerminated || deadOwnerWithoutLiveTurn) {
        continue;
      }
      active += 1;
    }
    return active;
  }

  private moveRowsToConfirmOverflow(
    appId: string,
    sourceNonce: string,
    chatId: string,
    topicKey: string,
    peerKey: string,
    messageIds: string[],
    bucket: BotRoundBucketSnapshot,
    now: number,
  ): number {
    if (messageIds.length === 0) return 0;
    const overflowNonce = confirmOverflowNonce(topicKey, peerKey);
    const countRow = this.stmt(
      'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? AND approved = 0',
    ).get(appId, overflowNonce) as { max_seq?: unknown } | undefined;
    let maxSeq = Number(countRow?.max_seq ?? 0);
    let moved = 0;

    for (const msgId of messageIds) {
      const row = this.stmt(`
        SELECT payload_json, held_at, held_seq, reply_in_thread, peer_name
        FROM bot_round_held_messages
        WHERE app_id = ? AND nonce = ? AND message_id = ? AND approved = 0
      `).get(appId, sourceNonce, msgId) as Record<string, unknown> | undefined;
      if (!row) continue;
      const heldAt = Number(row.held_at) || 0;
      const heldSeq = Number(row.held_seq) || 0;
      const expired = now - heldAt >= BOT_ROUND_PENDING_TTL_MS || isBeforeHumanReset(heldSeq, heldAt, bucket);
      const dup = Boolean(this.stmt(
        'SELECT 1 FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? AND message_id = ?',
      ).get(appId, overflowNonce, msgId));
      // Never silently drop already-persisted card overflow rows during internal
      // migration: delete from sourceNonce ONLY after confirmed INSERT into
      // overflowNonce, verified duplicate, or deterministic expiry/corruption.
      if (!expired && !dup && typeof row.payload_json === 'string') {
        maxSeq += 1;
        moved += 1;
        this.stmt(`
          INSERT INTO bot_round_held_messages (
            app_id, nonce, message_id, seq, chat_id, topic_key, peer_key, payload_json,
            held_at, held_seq, wait_kind, reply_in_thread, peer_name, approved
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirm_overflow', ?, ?, 0)
        `).run(
          appId, overflowNonce, msgId, maxSeq, chatId, topicKey, peerKey,
          row.payload_json, heldAt, heldSeq,
          Number(row.reply_in_thread) !== 0 ? 1 : 0,
          row.peer_name ?? null,
        );
        this.stmt('DELETE FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? AND message_id = ? AND approved = 0')
          .run(appId, sourceNonce, msgId);
      } else if (expired || dup || typeof row.payload_json !== 'string') {
        this.stmt('DELETE FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? AND message_id = ? AND approved = 0')
          .run(appId, sourceNonce, msgId);
      }
    }
    return moved;
  }

  private absorbQueuedKindIntoNonce(
    appId: string,
    sourceNonce: string,
    waitKind: 'in_flight' | 'confirm_overflow',
    chatId: string,
    topicKey: string,
    peerKey: string,
    targetNonce: string,
    bucket: BotRoundBucketSnapshot,
    now: number,
  ): { moved: number; firstMessageId?: string; firstReplyInThread?: boolean; firstPeerName?: string } {
    const rows = this.stmt(`
      SELECT message_id, payload_json, held_at, held_seq, reply_in_thread, peer_name
      FROM bot_round_held_messages
      WHERE app_id = ? AND nonce = ? AND approved = 0 AND wait_kind = ?
      ORDER BY held_seq ASC, held_at ASC, seq ASC
    `).all(appId, sourceNonce, waitKind) as Array<Record<string, unknown>>;
    if (rows.length === 0) return { moved: 0 };

    const countRow = this.stmt(
      'SELECT COUNT(*) AS cnt, COALESCE(MAX(seq), 0) AS max_seq FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? AND approved = 0',
    ).get(appId, targetNonce) as { cnt?: unknown; max_seq?: unknown } | undefined;
    let count = Number(countRow?.cnt ?? 0);
    let maxSeq = Number(countRow?.max_seq ?? 0);
    let moved = 0;
    let firstMessageId: string | undefined;
    let firstReplyInThread: boolean | undefined;
    let firstPeerName: string | undefined;
    const overflowNonce = confirmOverflowNonce(topicKey, peerKey);
    let overflowMaxSeq: number | null = null;

    for (const row of rows) {
      const msgId = String(row.message_id ?? '');
      const heldAt = Number(row.held_at) || 0;
      const heldSeq = Number(row.held_seq) || 0;
      const expired = now - heldAt >= BOT_ROUND_PENDING_TTL_MS || isBeforeHumanReset(heldSeq, heldAt, bucket);
      const alreadyActive = Boolean(this.stmt(
        "SELECT 1 FROM bot_round_admitted_turns WHERE app_id = ? AND trigger_message_id = ? AND state IN ('in_flight', 'completed')",
      ).get(appId, msgId)) || Boolean(this.stmt(
        'SELECT 1 FROM bot_round_completed_turns WHERE app_id = ? AND trigger_message_id = ?',
      ).get(appId, msgId));
      const dup = Boolean(this.stmt(
        'SELECT 1 FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? AND message_id = ?',
      ).get(appId, targetNonce, msgId));
      if (expired || alreadyActive || dup || typeof row.payload_json !== 'string') {
        this.stmt('DELETE FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? AND message_id = ?')
          .run(appId, sourceNonce, msgId);
        continue;
      }
      if (count < BOT_ROUND_MAX_HELD_MESSAGES) {
        maxSeq += 1;
        count += 1;
        moved += 1;
        if (!firstMessageId) {
          firstMessageId = msgId;
          firstReplyInThread = Number(row.reply_in_thread) !== 0;
          firstPeerName = typeof row.peer_name === 'string' && row.peer_name ? row.peer_name : undefined;
        }
        this.stmt(`
          INSERT INTO bot_round_held_messages (
            app_id, nonce, message_id, seq, chat_id, topic_key, peer_key, payload_json,
            held_at, held_seq, wait_kind, reply_in_thread, peer_name
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirm', ?, ?)
        `).run(
          appId, targetNonce, msgId, maxSeq, chatId, topicKey, peerKey,
          row.payload_json, heldAt, heldSeq,
          Number(row.reply_in_thread) !== 0 ? 1 : 0,
          row.peer_name ?? null,
        );
        this.stmt('DELETE FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? AND message_id = ?')
          .run(appId, sourceNonce, msgId);
        continue;
      }
      // Target confirm card is full (5 rows): NEVER silently delete unmigrated
      // valid rows!
      //  - `confirm_overflow` rows stay untouched in `overflowNonce` in FIFO order.
      //  - `in_flight` rows that encountered a full confirm card are demoted to
      //    `confirm_overflow` (preserving original `held_seq`/`held_at`) so they
      //    wait behind older overflow rows and can NEVER be auto-approved without
      //    explicit human confirmation.
      if (waitKind === 'in_flight') {
        const dupInOverflow = Boolean(this.stmt(
          'SELECT 1 FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? AND message_id = ?',
        ).get(appId, overflowNonce, msgId));
        if (!dupInOverflow) {
          if (overflowMaxSeq === null) {
            const ovRow = this.stmt(
              'SELECT COALESCE(MAX(seq), 0) AS max_seq FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? AND approved = 0',
            ).get(appId, overflowNonce) as { max_seq?: unknown } | undefined;
            overflowMaxSeq = Number(ovRow?.max_seq ?? 0);
          }
          overflowMaxSeq += 1;
          this.stmt(`
            INSERT INTO bot_round_held_messages (
              app_id, nonce, message_id, seq, chat_id, topic_key, peer_key, payload_json,
              held_at, held_seq, wait_kind, reply_in_thread, peer_name, approved
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirm_overflow', ?, ?, 0)
          `).run(
            appId, overflowNonce, msgId, overflowMaxSeq, chatId, topicKey, peerKey,
            row.payload_json, heldAt, heldSeq,
            Number(row.reply_in_thread) !== 0 ? 1 : 0,
            row.peer_name ?? null,
          );
        }
        this.stmt('DELETE FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? AND message_id = ?')
          .run(appId, sourceNonce, msgId);
      }
    }
    return { moved, firstMessageId, firstReplyInThread, firstPeerName };
  }

  private absorbDeferredInFlightIntoNonce(
    appId: string,
    chatId: string,
    topicKey: string,
    peerKey: string,
    targetNonce: string,
    bucket: BotRoundBucketSnapshot,
    now: number,
  ): { moved: number; firstMessageId?: string; firstReplyInThread?: boolean; firstPeerName?: string } {
    // Preserve strict FIFO order: older unapproved confirm-overflow rows precede newer in-flight rows!
    const fromOverflow = this.absorbQueuedKindIntoNonce(
      appId, confirmOverflowNonce(topicKey, peerKey), 'confirm_overflow', chatId, topicKey, peerKey, targetNonce, bucket, now,
    );
    const fromInFlight = this.absorbQueuedKindIntoNonce(
      appId, deferredInFlightNonce(topicKey, peerKey), 'in_flight', chatId, topicKey, peerKey, targetNonce, bucket, now,
    );
    return {
      moved: fromOverflow.moved + fromInFlight.moved,
      firstMessageId: fromOverflow.firstMessageId ?? fromInFlight.firstMessageId,
      firstReplyInThread: fromOverflow.firstMessageId ? fromOverflow.firstReplyInThread : fromInFlight.firstReplyInThread,
      firstPeerName: fromOverflow.firstMessageId ? fromOverflow.firstPeerName : fromInFlight.firstPeerName,
    };
  }

  private hasDeferredInFlightRows(appId: string, topicKey: string, peerKey: string): boolean {
    const row = this.stmt(`
      SELECT 1 FROM bot_round_held_messages
      WHERE app_id = ? AND nonce = ? AND approved = 0 AND wait_kind = 'in_flight'
      LIMIT 1
    `).get(appId, deferredInFlightNonce(topicKey, peerKey));
    return Boolean(row);
  }

  private hasConfirmOverflowRows(appId: string, topicKey: string, peerKey: string): boolean {
    const row = this.stmt(`
      SELECT 1 FROM bot_round_held_messages
      WHERE app_id = ? AND nonce = ? AND approved = 0 AND wait_kind = 'confirm_overflow'
      LIMIT 1
    `).get(appId, confirmOverflowNonce(topicKey, peerKey));
    return Boolean(row);
  }

  private hasApprovedHeldRowsForBucket(
    appId: string,
    chatId: string,
    topicKey: string,
    peerKey: string,
    now: number,
  ): boolean {
    const row = this.stmt(`
      SELECT 1 FROM bot_round_held_messages h
      WHERE h.app_id = ? AND h.chat_id = ? AND h.topic_key = ? AND h.peer_key = ?
        AND h.approved = 1
        AND (? - h.held_at) < ?
        AND NOT EXISTS (
          SELECT 1 FROM bot_round_completed_turns c
          WHERE c.app_id = h.app_id AND c.trigger_message_id = h.message_id
        )
        AND NOT EXISTS (
          SELECT 1 FROM bot_round_admitted_turns a
          WHERE a.app_id = h.app_id AND a.trigger_message_id = h.message_id AND a.state IN ('completed', 'released')
        )
      LIMIT 1
    `).get(appId, chatId, topicKey, peerKey, now, BOT_ROUND_PENDING_TTL_MS);
    return Boolean(row);
  }

  /** Read-only list of buckets holding unapproved `in_flight` or `confirm_overflow` rows for `appId`. */
  listDeferredAndOverflowBuckets(appId: string): Array<{ chatId: string; topicKey: string; peerKey: string }> {
    const a = safeToken(appId);
    const rows = this.stmt(`
      SELECT DISTINCT chat_id, topic_key, peer_key
      FROM bot_round_held_messages
      WHERE app_id = ? AND approved = 0 AND wait_kind IN ('in_flight', 'confirm_overflow')
    `).all(a) as Array<{ chat_id?: unknown; topic_key?: unknown; peer_key?: unknown }>;
    return rows.map(r => ({
      chatId: String(r.chat_id ?? ''),
      topicKey: String(r.topic_key ?? ''),
      peerKey: String(r.peer_key ?? ''),
    })).filter(b => b.chatId && b.topicKey && b.peerKey);
  }

  /**
   * Read-only check whether `appId` currently has retryable pending outbound
   * notifications (confirm cards or pause notices) or unreleased approved rows.
   */
  hasRetryablePendingWork(appId: string): boolean {
    const a = safeToken(appId);
    const pendingOutbound = this.stmt(`
      SELECT 1 FROM bot_round_buckets
      WHERE app_id = ?
        AND (
          (pending_nonce IS NOT NULL AND pending_card_state = 'pending')
          OR (stopped_until_human = 1 AND pause_notice_state = 'pending')
        )
      LIMIT 1
    `).get(a);
    if (pendingOutbound) return true;
    const pendingApproved = this.stmt(`
      SELECT 1 FROM bot_round_held_messages
      WHERE app_id = ? AND approved = 1 AND claim_token IS NULL
      LIMIT 1
    `).get(a);
    return Boolean(pendingApproved);
  }

  private findAuthorizedPairResetAfter(
    sourceAppId: string | null,
    targetAppId: string,
    chatId: string,
    topicKey: string,
    itemSeq: number,
    itemAt: number,
    isPairResetAuthorized?: (reset: PairHumanResetRecord) => boolean,
  ): PairHumanResetRecord | null {
    if (!sourceAppId || sourceAppId === targetAppId) return null;
    const rows = this.stmt(`
      SELECT source_app_id, target_app_id, chat_id, topic_key, human_union_id, reset_at, reset_seq
      FROM bot_round_pair_human_resets
      WHERE source_app_id = ? AND target_app_id = ? AND chat_id = ? AND topic_key = ?
      ORDER BY reset_seq DESC
    `).all(sourceAppId, targetAppId, chatId, topicKey) as Array<Record<string, unknown>>;
    for (const r of rows) {
      const resetSeq = Number(r.reset_seq) || 0;
      const resetAt = Number(r.reset_at) || 0;
      const isAfter = (itemSeq > 0 && resetSeq > 0)
        ? resetSeq > itemSeq
        : (resetAt > itemAt || (resetSeq > 0 && itemSeq === 0));
      if (!isAfter) continue;
      const rec: PairHumanResetRecord = {
        sourceAppId: String(r.source_app_id),
        targetAppId: String(r.target_app_id),
        chatId: String(r.chat_id),
        topicKey: String(r.topic_key),
        humanUnionId: typeof r.human_union_id === 'string' && r.human_union_id ? r.human_union_id : null,
        resetAt,
        resetSeq,
      };
      if (!isPairResetAuthorized || isPairResetAuthorized(rec)) {
        return rec;
      }
    }
    return null;
  }

  private applyPairResetToBucket(
    appId: string,
    bucket: BotRoundBucketSnapshot,
    resetSeq: number,
    resetAt: number,
    now: number,
  ): void {
    // Delete ONLY pre-reset held rows on THIS exact (appId, chatId, topicKey, peerKey) bucket!
    // NOTE: `bot_round_replay_watermarks` is intentionally retained so any already-leased
    // or durable-inbox-queued replay sees `held_seq < human_reset_seq` at final admission.
    this.stmt(`
      DELETE FROM bot_round_held_messages
      WHERE app_id = ? AND chat_id = ? AND topic_key = ? AND peer_key = ?
        AND ((held_seq > 0 AND held_seq < ?) OR (held_seq = 0 AND held_at < ?))
    `).run(appId, bucket.chatId, bucket.topicKey, bucket.peerKey, resetSeq, resetAt);
    this.stmt(`
      DELETE FROM bot_round_reject_notices
      WHERE app_id = ? AND chat_id = ? AND topic_key = ? AND peer_key = ?
    `).run(appId, bucket.chatId, bucket.topicKey, bucket.peerKey);

    // Release ONLY pre-reset in-flight turns on THIS exact bucket!
    this.stmt(`
      UPDATE bot_round_admitted_turns
      SET state = 'released', settled_at = ?
      WHERE app_id = ? AND chat_id = ? AND topic_key = ? AND peer_key = ? AND state = 'in_flight'
        AND ((admitted_seq > 0 AND admitted_seq < ?) OR (admitted_seq = 0 AND admitted_at < ?))
    `).run(now, appId, bucket.chatId, bucket.topicKey, bucket.peerKey, resetSeq, resetAt);

    if (bucket.humanResetSeq >= resetSeq) return;

    // Only clear bucket cycle state if no newer post-reset pending/activity already exists.
    const postResetHeld = bucket.pendingNonce
      ? this.stmt(`
          SELECT 1 FROM bot_round_held_messages
          WHERE app_id = ? AND nonce = ? AND approved = 0
          LIMIT 1
        `).get(appId, bucket.pendingNonce)
      : undefined;
    const postResetCompleted = this.stmt(`
      SELECT COUNT(*) AS cnt FROM bot_round_completed_turns c
      JOIN bot_round_admitted_turns a
        ON a.app_id = c.app_id AND a.trigger_message_id = c.trigger_message_id
      WHERE c.app_id = ? AND c.chat_id = ? AND c.topic_key = ? AND c.peer_key = ?
        AND a.admitted_seq > ?
    `).get(appId, bucket.chatId, bucket.topicKey, bucket.peerKey, resetSeq) as { cnt?: unknown } | undefined;

    const remainingCompleted = Number(postResetCompleted?.cnt ?? 0);
    bucket.completedRounds = remainingCompleted;
    if (remainingCompleted === 0) {
      bucket.budgetRounds = null;
      bucket.budgetPolicyMaxRounds = null;
      bucket.exemptUntilHuman = false;
      bucket.stoppedUntilHuman = false;
      this.clearPauseNoticeFields(bucket);
    }
    if (!postResetHeld) {
      this.clearPendingFields(bucket);
    }
    bucket.humanResetSeq = Math.max(bucket.humanResetSeq, resetSeq);
    bucket.humanResetAt = Math.max(bucket.humanResetAt, resetAt);
    bucket.updatedAt = now;
    this.upsertBucket(bucket);
  }

  /**
   * Evaluate an authorized inbound bot trigger BEFORE dispatching it to the CLI.
   *
   * - If `policy.mode === 'unlimited'`, allows immediately without mutating state.
   * - If this exact `messageId` is already `in_flight` or `completed`, allows idempotently.
   * - If `completedRounds + inFlight < effectiveBudget`, admits and reserves an
   *   `in_flight` slot (without incrementing `completedRounds` yet).
   * - If `completedRounds < effectiveBudget` but `completedRounds + inFlight >= effectiveBudget`,
   *   durably defers the burst trigger (`defer_in_flight`) so concurrent arrivals
   *   cannot overshoot `effectiveBudget` or emit a premature 0/N card.
   * - Once `completedRounds >= effectiveBudget` (before round N+1 starts), enters
   *   `confirm` (durable hold + crash-recoverable card send) or `pause` (durable
   *   stop + crash-recoverable single notice).
   */
  evaluateInboundBotTrigger(input: {
    appId: string;
    chatId: string;
    rootId: string | undefined;
    peerKey: string;
    /** Optional legacy `open_id` peerKey proven to belong to the same bot as `peerKey` on this receiver. */
    legacyPeerKey?: string;
    /** Optional resolved local sibling Lark app_id for `peerKey` (scopes co-hosted coalescing & sync to this exact pair). */
    peerAppId?: string;
    peerName?: string;
    messageId: string;
    policy: ResolvedBotRoundPolicy;
    payload?: unknown;
    replyInThread?: boolean;
    /** True for historical non-live `ingress-gap` backfill: never mutates live held/deferred/paused state when budget is unavailable. */
    historicalBackfill?: boolean;
    /** Live receiver-side authorization check for scoped co-hosted pair human resets when validating replayed held messages. */
    isPairResetAuthorized?: (reset: PairHumanResetRecord) => boolean;
    ownerId?: string;
    isTurnActive?: (triggerMessageId: string) => boolean | BotRoundTurnLiveness;
    isOwnerAlive?: (ownerId: string, pid: number | null) => boolean;
    now?: number;
  }): EvaluateInboundBotTriggerResult {
    const appId = safeToken(input.appId);
    const chatId = safeToken(input.chatId);
    const topicKey = botRoundTopicKey(chatId, input.rootId);
    const messageId = safeToken(input.messageId);
    const ownerId = input.ownerId ?? DEFAULT_PROCESS_OWNER_ID;
    const replyInThread = input.replyInThread !== false;
    const historicalBackfill = input.historicalBackfill === true;
    const now = input.now ?? Date.now();

    if (!isVerifiedBotRoundPeerKey(input.peerKey)) {
      return {
        decision: 'reject_unidentified',
        reason: 'unidentified_sender',
        topicKey,
        completedRounds: 0,
      };
    }
    const canonicalPeerKey = safeToken(input.peerKey);
    const cleanLegacy = input.legacyPeerKey ? safeToken(input.legacyPeerKey, '') : '';
    const explicitPeerAppId = input.peerAppId ? safeToken(input.peerAppId, '') : '';
    const inferredPeerAppId = !explicitPeerAppId && canonicalPeerKey.startsWith('cli_') ? canonicalPeerKey : '';

    const checkReplayStale = (
      buckets: BotRoundBucketSnapshot[],
      inTx: boolean,
    ): { decision: 'drop_stale_replay'; reason: 'human_reset'; topicKey: string; completedRounds: number } | null => {
      const wm = this.readReplayWatermark(appId, messageId);
      if (!wm || wm.chatId !== chatId || wm.topicKey !== topicKey) return null;
      const primaryBucket = buckets[0];
      for (const b of buckets) {
        if (isBeforeHumanReset(wm.heldSeq, wm.heldAt, b)) {
          return {
            decision: 'drop_stale_replay',
            reason: 'human_reset',
            topicKey,
            completedRounds: b.completedRounds,
          };
        }
      }
      const peerAppCandidates = new Set<string>();
      if (explicitPeerAppId && explicitPeerAppId !== appId) peerAppCandidates.add(explicitPeerAppId);
      if (inferredPeerAppId && inferredPeerAppId !== appId) peerAppCandidates.add(inferredPeerAppId);
      for (const b of buckets) {
        if (b.peerAppId && b.peerAppId !== appId) peerAppCandidates.add(b.peerAppId);
      }
      for (const candidatePeerApp of peerAppCandidates) {
        const pairReset = this.findAuthorizedPairResetAfter(
          candidatePeerApp,
          appId,
          chatId,
          topicKey,
          wm.heldSeq,
          wm.heldAt,
          input.isPairResetAuthorized,
        );
        if (pairReset) {
          const applyReset = (): void => {
            for (const b of buckets) {
              if (!b.peerAppId || b.peerAppId === candidatePeerApp) {
                this.applyPairResetToBucket(appId, b, pairReset.resetSeq, pairReset.resetAt, now);
              }
            }
          };
          if (inTx) applyReset();
          else if (buckets.length > 0) this.withWriteTransaction(applyReset);
          return {
            decision: 'drop_stale_replay',
            reason: 'human_reset',
            topicKey,
            completedRounds: primaryBucket?.completedRounds ?? 0,
          };
        }
      }
      return null;
    };

    if (input.policy.mode === 'unlimited') {
      // Explicit human Stop AND post-interjection stale replay invalidation MUST
      // still be enforced even after switching to `unlimited`!
      const candidateBuckets: BotRoundBucketSnapshot[] = [];
      const canonicalExisting = this.readBucket(appId, chatId, topicKey, canonicalPeerKey);
      if (canonicalExisting) candidateBuckets.push(canonicalExisting);
      if (cleanLegacy && cleanLegacy !== canonicalPeerKey) {
        const legacyExisting = this.readBucket(appId, chatId, topicKey, cleanLegacy);
        if (legacyExisting) candidateBuckets.push(legacyExisting);
      }
      const wm = this.readReplayWatermark(appId, messageId);
      if (wm && wm.peerKey && wm.peerKey !== canonicalPeerKey && wm.peerKey !== cleanLegacy) {
        const wmBucket = this.readBucket(appId, chatId, topicKey, wm.peerKey);
        if (wmBucket) candidateBuckets.push(wmBucket);
      }
      const stale = checkReplayStale(candidateBuckets, false);
      if (stale) return stale;
      const stopped = candidateBuckets.find(b => b.stoppedUntilHuman);
      if (stopped) {
        return {
          decision: 'drop_stopped',
          topicKey,
          completedRounds: stopped.completedRounds,
        };
      }
      return {
        decision: 'allow',
        reason: 'unlimited',
        topicKey,
        completedRounds: 0,
        budgetRounds: null,
      };
    }

    return this.withWriteTransaction(() => {
      const provisionalPeerAppId = (explicitPeerAppId || inferredPeerAppId || null);
      const readCandidateBuckets = (): BotRoundBucketSnapshot[] => {
        const out: BotRoundBucketSnapshot[] = [];
        const cBucket = this.readBucket(appId, chatId, topicKey, canonicalPeerKey);
        if (cBucket) out.push(cBucket);
        if (cleanLegacy && cleanLegacy !== canonicalPeerKey) {
          const lBucket = this.readBucket(appId, chatId, topicKey, cleanLegacy);
          if (lBucket && (!lBucket.peerAppId || !provisionalPeerAppId || lBucket.peerAppId === provisionalPeerAppId)) {
            out.push(lBucket);
          }
        }
        const wm = this.readReplayWatermark(appId, messageId);
        if (wm && wm.peerKey && wm.peerKey !== canonicalPeerKey && wm.peerKey !== cleanLegacy) {
          const wBucket = this.readBucket(appId, chatId, topicKey, wm.peerKey);
          if (wBucket) out.push(wBucket);
        }
        return out;
      };

      // 1) Stale approved/deferred replay check MUST run atomically at final
      // admission BEFORE `already_admitted`, budget reservation, or bucket mutation
      // so an authorized human reset (local or paired, even in the same ms)
      // invalidates already-claimed/in-inbox replays with zero new-cycle budget usage!
      const staleReplay = checkReplayStale(readCandidateBuckets(), true);
      if (staleReplay) return staleReplay;

      // 2) Historical non-live `ingress-gap` backfill: read-only suppression check
      // BEFORE any write/migration/absorption so historical backfill NEVER deletes
      // live deferred/pending rows, NEVER rolls back live confirm cards, and NEVER
      // puts a live topic into paused/stopped state. Within-budget/exempt history
      // still proceeds normally below.
      if (historicalBackfill) {
        const existingAdmittedHist = this.stmt(
          "SELECT state FROM bot_round_admitted_turns WHERE app_id = ? AND trigger_message_id = ? AND state IN ('in_flight', 'completed')",
        ).get(appId, messageId) as { state?: unknown } | undefined;
        const alreadyCompletedHist = this.stmt(
          'SELECT 1 FROM bot_round_completed_turns WHERE app_id = ? AND trigger_message_id = ?',
        ).get(appId, messageId);
        const cBucket = this.readBucket(appId, chatId, topicKey, canonicalPeerKey);
        const rawLegacyBucket = cleanLegacy && cleanLegacy !== canonicalPeerKey
          ? this.readBucket(appId, chatId, topicKey, cleanLegacy)
          : undefined;
        const lBucket = rawLegacyBucket && (!rawLegacyBucket.peerAppId || !provisionalPeerAppId || rawLegacyBucket.peerAppId === provisionalPeerAppId)
          ? rawLegacyBucket
          : undefined;
        const useLegacyOnly = Boolean(lBucket && lBucket.pendingNonce !== null);
        const viewBucket: BotRoundBucketSnapshot = useLegacyOnly
          ? lBucket!
          : (cBucket && lBucket
              ? {
                  ...cBucket,
                  completedRounds: cBucket.completedRounds + lBucket.completedRounds,
                  budgetRounds: cBucket.budgetRounds !== null && lBucket.budgetRounds !== null
                    ? Math.min(cBucket.budgetRounds, lBucket.budgetRounds)
                    : (cBucket.budgetRounds ?? lBucket.budgetRounds),
                  budgetPolicyMaxRounds: cBucket.budgetPolicyMaxRounds !== null && lBucket.budgetPolicyMaxRounds !== null
                    ? Math.min(cBucket.budgetPolicyMaxRounds, lBucket.budgetPolicyMaxRounds)
                    : (cBucket.budgetPolicyMaxRounds ?? lBucket.budgetPolicyMaxRounds),
                  exemptUntilHuman: cBucket.exemptUntilHuman || lBucket.exemptUntilHuman,
                  stoppedUntilHuman: cBucket.stoppedUntilHuman || lBucket.stoppedUntilHuman,
                }
              : (cBucket ?? lBucket ?? this.emptyBucket(appId, chatId, topicKey, canonicalPeerKey, now)));
        const effectiveBudgetHist = resolveEffectiveBotRoundBudget(viewBucket, input.policy);
        if (existingAdmittedHist || alreadyCompletedHist) {
          return {
            decision: 'allow',
            reason: 'already_admitted',
            topicKey,
            completedRounds: viewBucket.completedRounds,
            budgetRounds: effectiveBudgetHist,
          };
        }
        if (viewBucket.stoppedUntilHuman) {
          return {
            decision: 'drop_stopped',
            topicKey,
            completedRounds: viewBucket.completedRounds,
          };
        }
        if (!viewBucket.exemptUntilHuman) {
          let activeInFlightHist = 0;
          let hasLiveWaiting = viewBucket.pendingNonce !== null;
          if (useLegacyOnly && lBucket) {
            activeInFlightHist = this.countActiveInFlightReadOnly(appId, chatId, topicKey, lBucket.peerKey, lBucket, input);
            hasLiveWaiting = hasLiveWaiting
              || this.hasDeferredInFlightRows(appId, topicKey, lBucket.peerKey)
              || this.hasConfirmOverflowRows(appId, topicKey, lBucket.peerKey);
          } else {
            if (cBucket) {
              activeInFlightHist += this.countActiveInFlightReadOnly(appId, chatId, topicKey, cBucket.peerKey, cBucket, input);
              hasLiveWaiting = hasLiveWaiting
                || this.hasDeferredInFlightRows(appId, topicKey, cBucket.peerKey)
                || this.hasConfirmOverflowRows(appId, topicKey, cBucket.peerKey);
            }
            if (lBucket) {
              activeInFlightHist += this.countActiveInFlightReadOnly(appId, chatId, topicKey, lBucket.peerKey, lBucket, input);
              hasLiveWaiting = hasLiveWaiting
                || this.hasDeferredInFlightRows(appId, topicKey, lBucket.peerKey)
                || this.hasConfirmOverflowRows(appId, topicKey, lBucket.peerKey);
            }
          }
          if (hasLiveWaiting || viewBucket.completedRounds + activeInFlightHist >= effectiveBudgetHist) {
            if (viewBucket.completedRounds < effectiveBudgetHist) {
              return {
                decision: 'ingress_gap_suppressed',
                reason: 'in_flight_budget_reserved',
                topicKey,
                completedRounds: viewBucket.completedRounds,
                budgetRounds: effectiveBudgetHist,
              };
            }
            return {
              decision: 'ingress_gap_suppressed',
              reason: input.policy.mode === 'pause' ? 'pause_limit_reached' : 'confirm_limit_reached',
              topicKey,
              completedRounds: viewBucket.completedRounds,
              budgetRounds: effectiveBudgetHist,
            };
          }
        }
      }

      this.maybePruneHistory(now);
      this.registerOwner(ownerId, now);

      const { effectivePeerKey: peerKey, bucket } = this.resolveOrMigrateLegacyBucket(
        appId,
        chatId,
        topicKey,
        canonicalPeerKey,
        input.legacyPeerKey,
        provisionalPeerAppId && provisionalPeerAppId !== appId ? provisionalPeerAppId : null,
        now,
      );
      const resolvedPeerAppId = explicitPeerAppId || inferredPeerAppId || bucket.peerAppId || null;
      if (resolvedPeerAppId && resolvedPeerAppId !== appId) {
        bucket.peerAppId = resolvedPeerAppId;
      }

      // Idempotency guard: duplicate webhook delivery or replay of an active
      // `in_flight` or already-`completed` trigger must never block or double-count.
      const existingAdmitted = this.stmt(
        "SELECT state FROM bot_round_admitted_turns WHERE app_id = ? AND trigger_message_id = ? AND state IN ('in_flight', 'completed')",
      ).get(appId, messageId) as { state?: unknown } | undefined;
      const alreadyCompleted = this.stmt(
        'SELECT 1 FROM bot_round_completed_turns WHERE app_id = ? AND trigger_message_id = ?',
      ).get(appId, messageId);
      if (existingAdmitted || alreadyCompleted) {
        return {
          decision: 'allow',
          reason: 'already_admitted',
          topicKey,
          completedRounds: bucket.completedRounds,
          budgetRounds: resolveEffectiveBotRoundBudget(bucket, input.policy),
        };
      }

      // Lazy expiry of stale pending confirm card (24h TTL).
      if (
        bucket.pendingNonce !== null
        && bucket.pendingCreatedAt !== null
        && now - bucket.pendingCreatedAt >= BOT_ROUND_PENDING_TTL_MS
      ) {
        this.clearPendingOnBucket(appId, bucket);
      }

      if (bucket.stoppedUntilHuman) {
        const pauseOwnerAlive = bucket.pauseNoticeState === 'sending'
          && (
            (bucket.pauseNoticeOwner === ownerId && bucket.pauseNoticeClaimedAt !== null && now - bucket.pauseNoticeClaimedAt < BOT_ROUND_NOTIFY_LEASE_MS)
            || (bucket.pauseNoticeOwner !== ownerId && !this.isOwnerProvablyDead(bucket.pauseNoticeOwner, input))
          );
        if (input.policy.mode === 'pause' && bucket.pauseNoticeState !== 'sent' && !pauseOwnerAlive) {
          const effectiveBudget = resolveEffectiveBotRoundBudget(bucket, input.policy);
          if (bucket.pauseSeq <= 0) bucket.pauseSeq = this.nextTxSeq();
          const pauseNoticeToken = randomUUID();
          bucket.pauseNoticeSent = false;
          bucket.pauseNoticeState = 'sending';
          bucket.pauseNoticeOwner = ownerId;
          bucket.pauseNoticeToken = pauseNoticeToken;
          bucket.pauseNoticeClaimedAt = now;
          bucket.pauseNoticeTargetMessageId = bucket.pauseNoticeTargetMessageId ?? messageId;
          bucket.pauseNoticeReplyInThread = replyInThread;
          bucket.pauseNoticePeerName = input.peerName?.trim() || bucket.pauseNoticePeerName;
          bucket.pauseNoticeLimit = effectiveBudget;
          bucket.updatedAt = now;
          this.upsertBucket(bucket);
          return {
            decision: 'pause',
            topicKey,
            peerKey,
            completedRounds: bucket.completedRounds,
            budgetRounds: effectiveBudget,
            sendPauseNotice: true,
            pauseSeq: bucket.pauseSeq,
            pauseNoticeOwner: ownerId,
            pauseNoticeToken,
            targetMessageId: bucket.pauseNoticeTargetMessageId,
            replyInThread: bucket.pauseNoticeReplyInThread,
            peerName: bucket.pauseNoticePeerName ?? undefined,
          };
        }
        return {
          decision: 'drop_stopped',
          topicKey,
          completedRounds: bucket.completedRounds,
        };
      }

      const recordAdmitted = (): void => {
        const admittedSeq = this.nextTxSeq();
        this.stmt(`
          INSERT INTO bot_round_admitted_turns (
            app_id, trigger_message_id, chat_id, topic_key, peer_key,
            admitted_at, admitted_seq, state, settled_at, owner_id, heartbeat_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'in_flight', NULL, ?, ?)
          ON CONFLICT (app_id, trigger_message_id) DO UPDATE SET
            chat_id = excluded.chat_id,
            topic_key = excluded.topic_key,
            peer_key = excluded.peer_key,
            admitted_at = excluded.admitted_at,
            admitted_seq = excluded.admitted_seq,
            state = 'in_flight',
            settled_at = NULL,
            owner_id = excluded.owner_id,
            heartbeat_at = excluded.heartbeat_at
        `).run(appId, messageId, chatId, topicKey, peerKey, now, admittedSeq, ownerId, now);
      };

      if (bucket.exemptUntilHuman) {
        recordAdmitted();
        bucket.updatedAt = now;
        this.upsertBucket(bucket);
        return {
          decision: 'allow',
          reason: 'exempt',
          topicKey,
          completedRounds: bucket.completedRounds,
          budgetRounds: null,
        };
      }

      const effectiveBudget = resolveEffectiveBotRoundBudget(bucket, input.policy);
      const inFlight = this.countActiveInFlight(appId, chatId, topicKey, peerKey, bucket, now, input);
      // Never let a new inbound trigger jump ahead of an open unapproved confirm
      // card on this bucket (e.g. an under-budget confirm card surfaced for
      // preserved `confirm_overflow` rows): hold it in FIFO order onto the open card.
      const hasOpenConfirmCard = input.policy.mode === 'confirm' && bucket.pendingNonce !== null;

      if (!hasOpenConfirmCard && bucket.completedRounds + inFlight < effectiveBudget) {
        recordAdmitted();
        bucket.updatedAt = now;
        this.upsertBucket(bucket);
        return {
          decision: 'allow',
          reason: 'within_budget',
          topicKey,
          completedRounds: bucket.completedRounds,
          budgetRounds: effectiveBudget,
        };
      }

      // Burst protection: completed rounds are still below budget, but active
      // in-flight turns already reserve the remaining slots. Hold durably so
      // concurrent triggers never overshoot N and never emit a premature 0/N card.
      if (!hasOpenConfirmCard && bucket.completedRounds < effectiveBudget) {
        const held = this.holdMessageForNonce(
          appId,
          deferredInFlightNonce(topicKey, peerKey),
          chatId,
          topicKey,
          peerKey,
          messageId,
          input.payload,
          now,
          { waitKind: 'in_flight', replyInThread, peerName: input.peerName },
        );
        const seqRow = this.stmt(`
          SELECT COALESCE(MAX(admitted_seq), 0) AS max_seq
          FROM bot_round_admitted_turns
          WHERE app_id = ? AND chat_id = ? AND topic_key = ? AND peer_key = ? AND state = 'in_flight'
        `).get(appId, chatId, topicKey, peerKey) as { max_seq?: unknown } | undefined;
        const maxInFlightSeq = Number(seqRow?.max_seq ?? 0);
        bucket.updatedAt = now;
        this.upsertBucket(bucket);
        return {
          decision: 'defer_in_flight',
          topicKey,
          peerKey,
          inFlightCycleKey: `${bucket.completedRounds}:${bucket.humanResetSeq}:${maxInFlightSeq}`,
          completedRounds: bucket.completedRounds,
          inFlightRounds: inFlight,
          budgetRounds: effectiveBudget,
          heldCount: held.heldCount,
          overflow: held.overflow,
          ...(held.overflowReason ? { overflowReason: held.overflowReason } : {}),
          duplicate: held.duplicate,
        };
      }

      // Reached budget (completedRounds >= effectiveBudget) -> before round N+1 starts!
      if (input.policy.mode === 'pause') {
        if (bucket.pendingNonce !== null) {
          this.clearPendingOnBucket(appId, bucket);
        }
        // Discard any deferred in-flight / overflow messages once paused.
        this.stmt('DELETE FROM bot_round_held_messages WHERE app_id = ? AND nonce IN (?, ?) AND approved = 0')
          .run(appId, deferredInFlightNonce(topicKey, peerKey), confirmOverflowNonce(topicKey, peerKey));
        const sendPauseNotice = bucket.pauseNoticeState !== 'sent';
        // Every NEW pause cycle (transitioning stoppedUntilHuman false -> true)
        // MUST allocate a fresh monotonic pauseSeq so its Feishu idempotency UUID
        // never collides with an earlier cycle and stale callbacks cannot cross cycles!
        const pauseSeq = this.nextTxSeq();
        const pauseNoticeToken = sendPauseNotice ? randomUUID() : undefined;
        bucket.stoppedUntilHuman = true;
        bucket.pauseSeq = pauseSeq;
        if (sendPauseNotice) {
          bucket.pauseNoticeSent = false;
          bucket.pauseNoticeState = 'sending';
          bucket.pauseNoticeOwner = ownerId;
          bucket.pauseNoticeToken = pauseNoticeToken ?? null;
          bucket.pauseNoticeClaimedAt = now;
          bucket.pauseNoticeTargetMessageId = messageId;
          bucket.pauseNoticeReplyInThread = replyInThread;
          bucket.pauseNoticePeerName = input.peerName?.trim() || null;
          bucket.pauseNoticeLimit = effectiveBudget;
        }
        bucket.updatedAt = now;
        this.upsertBucket(bucket);
        return {
          decision: 'pause',
          topicKey,
          peerKey,
          completedRounds: bucket.completedRounds,
          budgetRounds: effectiveBudget,
          sendPauseNotice,
          pauseSeq,
          ...(sendPauseNotice ? { pauseNoticeOwner: ownerId, pauseNoticeToken } : {}),
          targetMessageId: bucket.pauseNoticeTargetMessageId ?? messageId,
          replyInThread: bucket.pauseNoticeReplyInThread,
          peerName: bucket.pauseNoticePeerName ?? undefined,
        };
      }

      // mode === 'confirm'
      const peerHasSentCard = this.findActivePeerSentCard(resolvedPeerAppId, appId, chatId, topicKey, now);

      if (bucket.pendingNonce !== null) {
        this.absorbDeferredInFlightIntoNonce(appId, chatId, topicKey, peerKey, bucket.pendingNonce, bucket, now);
        const held = this.holdMessageForNonce(
          appId, bucket.pendingNonce, chatId, topicKey, peerKey, messageId, input.payload, now,
          { waitKind: 'confirm', replyInThread, peerName: input.peerName },
        );

        const livePolicyMax = input.policy.maxRounds || BOT_ROUND_DEFAULT_MAX_ROUNDS;
        const storedStep = bucket.pendingMaxRounds ?? livePolicyMax;
        const clampedStep = Math.max(1, Math.min(storedStep, livePolicyMax));
        const continueStep = bucket.completedRounds < effectiveBudget
          ? Math.max(1, Math.min(clampedStep, effectiveBudget - bucket.completedRounds))
          : clampedStep;
        const targetMessageId = bucket.pendingCardTargetMessageId ?? messageId;

        // 1) Coalesced bucket whose sibling card is no longer active -> promote and send our own card.
        if (bucket.pendingCardState === 'coalesced' && !peerHasSentCard) {
          bucket.pendingMaxRounds = continueStep;
          bucket.pendingCoalesced = false;
          bucket.pendingCardState = 'sending';
          bucket.pendingCardOwner = ownerId;
          bucket.pendingCardClaimedAt = now;
          bucket.pendingCardTargetMessageId = targetMessageId;
          bucket.pendingCardReplyInThread = replyInThread;
          bucket.pendingCreatedAt = now;
          bucket.updatedAt = now;
          this.upsertBucket(bucket);
          return {
            decision: 'confirm_new',
            topicKey,
            peerKey,
            nonce: bucket.pendingNonce,
            targetMessageId,
            replyInThread: bucket.pendingCardReplyInThread,
            peerName: bucket.pendingPeerName ?? undefined,
            completedRounds: bucket.completedRounds,
            budgetRounds: effectiveBudget,
            continueStep,
            heldCount: held.heldCount,
            ...(held.overflow ? { overflow: true, overflowReason: held.overflowReason } : {}),
            coalescedWithLocalPeerCard: false,
          };
        }

        // 2) Failed (`pending`) or crash-orphaned (`sending` from provably dead owner or expired same-owner lease) ->
        // either coalesce if peer now has a confirmed-sent card, or re-claim and send!
        const sendOrphaned = bucket.pendingCardState === 'pending'
          || (bucket.pendingCardState === 'sending' && (
            bucket.pendingCardOwner !== ownerId
              ? this.isOwnerProvablyDead(bucket.pendingCardOwner, input)
              : (bucket.pendingCardClaimedAt === null || now - bucket.pendingCardClaimedAt >= BOT_ROUND_NOTIFY_LEASE_MS)
          ));
        if (sendOrphaned) {
          if (peerHasSentCard) {
            bucket.pendingCoalesced = true;
            bucket.pendingCardState = 'coalesced';
            bucket.pendingCardOwner = null;
            bucket.pendingCardClaimedAt = null;
            bucket.updatedAt = now;
            this.upsertBucket(bucket);
            return {
              decision: 'confirm_held',
              topicKey,
              peerKey,
              nonce: bucket.pendingNonce,
              completedRounds: bucket.completedRounds,
              budgetRounds: effectiveBudget,
              heldCount: held.heldCount,
              overflow: held.overflow,
              ...(held.overflowReason ? { overflowReason: held.overflowReason } : {}),
              duplicate: held.duplicate,
            };
          }
          bucket.pendingMaxRounds = continueStep;
          bucket.pendingCoalesced = false;
          bucket.pendingCardState = 'sending';
          bucket.pendingCardOwner = ownerId;
          bucket.pendingCardClaimedAt = now;
          bucket.pendingCardTargetMessageId = targetMessageId;
          bucket.pendingCardReplyInThread = replyInThread;
          bucket.updatedAt = now;
          this.upsertBucket(bucket);
          return {
            decision: 'confirm_new',
            topicKey,
            peerKey,
            nonce: bucket.pendingNonce,
            targetMessageId,
            replyInThread: bucket.pendingCardReplyInThread,
            peerName: bucket.pendingPeerName ?? undefined,
            completedRounds: bucket.completedRounds,
            budgetRounds: effectiveBudget,
            continueStep,
            heldCount: held.heldCount,
            ...(held.overflow ? { overflow: true, overflowReason: held.overflowReason } : {}),
            coalescedWithLocalPeerCard: false,
          };
        }

        bucket.updatedAt = now;
        this.upsertBucket(bucket);
        return {
          decision: 'confirm_held',
          topicKey,
          peerKey,
          nonce: bucket.pendingNonce,
          completedRounds: bucket.completedRounds,
          budgetRounds: effectiveBudget,
          heldCount: held.heldCount,
          overflow: held.overflow,
          ...(held.overflowReason ? { overflowReason: held.overflowReason } : {}),
          duplicate: held.duplicate,
        };
      }

      const nonce = randomUUID();
      const continueStep = input.policy.maxRounds || BOT_ROUND_DEFAULT_MAX_ROUNDS;
      const coalesced = peerHasSentCard;
      const absorbed = this.absorbDeferredInFlightIntoNonce(appId, chatId, topicKey, peerKey, nonce, bucket, now);
      const held = this.holdMessageForNonce(
        appId, nonce, chatId, topicKey, peerKey, messageId, input.payload, now,
        { waitKind: 'confirm', replyInThread, peerName: input.peerName },
      );
      if (held.heldCount === 0 && held.overflow) {
        // Never create a broken 0-held pending card when the sole trigger is unpersistable (>64 KiB).
        return {
          decision: 'reject_unpersisted',
          reason: held.overflowReason ?? 'payload_too_large',
          stage: 'confirm',
          topicKey,
          completedRounds: bucket.completedRounds,
          budgetRounds: effectiveBudget,
          heldCount: 0,
        };
      }
      const targetMessageId = absorbed.firstMessageId ?? messageId;
      const targetReplyInThread = absorbed.firstReplyInThread ?? replyInThread;
      const targetPeerName = input.peerName?.trim() || absorbed.firstPeerName || null;

      bucket.pendingNonce = nonce;
      bucket.pendingCardMessageId = null;
      bucket.pendingCreatedAt = now;
      bucket.pendingMaxRounds = continueStep;
      bucket.pendingPeerName = targetPeerName;
      bucket.pendingCoalesced = coalesced;
      bucket.pendingCardState = coalesced ? 'coalesced' : 'sending';
      bucket.pendingCardOwner = coalesced ? null : ownerId;
      bucket.pendingCardClaimedAt = coalesced ? null : now;
      bucket.pendingCardTargetMessageId = targetMessageId;
      bucket.pendingCardReplyInThread = targetReplyInThread;
      bucket.updatedAt = now;
      this.upsertBucket(bucket);

      return {
        decision: 'confirm_new',
        topicKey,
        peerKey,
        nonce,
        targetMessageId,
        replyInThread: targetReplyInThread,
        peerName: targetPeerName ?? undefined,
        completedRounds: bucket.completedRounds,
        budgetRounds: effectiveBudget,
        continueStep,
        heldCount: held.heldCount,
        ...(held.overflow ? { overflow: true, overflowReason: held.overflowReason } : {}),
        coalescedWithLocalPeerCard: coalesced,
      };
    });
  }

  /** Bind the Feishu interactive card message_id after send succeeds (for anti-forgery verification & coalescing). */
  attachPendingCardMessageId(
    appId: string,
    chatId: string,
    topicKey: string,
    peerKey: string,
    nonce: string,
    cardMessageId: string,
  ): boolean {
    return this.withWriteTransaction(() => {
      const bucket = this.readBucket(safeToken(appId), safeToken(chatId), topicKey, safeToken(peerKey));
      if (!bucket || bucket.pendingNonce !== nonce) return false;
      bucket.pendingCardMessageId = cardMessageId;
      bucket.pendingCardState = 'sent';
      bucket.pendingCoalesced = false;
      bucket.pendingCardOwner = null;
      bucket.pendingCardClaimedAt = null;
      this.upsertBucket(bucket);
      return true;
    });
  }

  /**
   * Release sending ownership after a transient confirm-card send failure while
   * keeping `pendingNonce` and held trigger payloads durably persisted so the
   * next retry, trigger, or startup recovery can resend the card without losing
   * any held message.
   */
  markPendingCardSendFailed(
    appId: string,
    chatId: string,
    topicKey: string,
    peerKey: string,
    nonce: string,
  ): boolean {
    return this.withWriteTransaction(() => {
      const bucket = this.readBucket(safeToken(appId), safeToken(chatId), topicKey, safeToken(peerKey));
      if (!bucket || bucket.pendingNonce !== nonce) return false;
      if (bucket.pendingCardState === 'sent') return false;
      bucket.pendingCardState = 'pending';
      bucket.pendingCardOwner = null;
      bucket.pendingCardClaimedAt = null;
      this.upsertBucket(bucket);
      return true;
    });
  }

  /** Roll back a pending card and discard its unapproved held rows (only for non-durable/explicit abort). */
  rollbackPendingCard(
    appId: string,
    chatId: string,
    topicKey: string,
    peerKey: string,
    nonce: string,
  ): boolean {
    return this.withWriteTransaction(() => {
      const a = safeToken(appId);
      const c = safeToken(chatId);
      const p = safeToken(peerKey);
      const bucket = this.readBucket(a, c, topicKey, p);
      if (!bucket || bucket.pendingNonce !== nonce) return false;
      this.clearPendingOnBucket(a, bucket);
      this.upsertBucket(bucket);
      return true;
    });
  }

  /**
   * Confirm that the single pause notice for this exact pause cycle & attempt
   * was accepted by Feishu with a real message receipt. Fenced by
   * `pauseNoticeState === 'sending'` plus optional `(pauseSeq, ownerId, token)`
   * so late completions from an earlier pause cycle or superseded send attempt
   * can NEVER mark a newer cycle `'sent'`.
   */
  markPauseNoticeSent(
    appId: string,
    chatId: string,
    topicKey: string,
    peerKey: string,
    fence?: PauseNoticeFence,
  ): boolean {
    return this.withWriteTransaction(() => {
      const a = safeToken(appId);
      const c = safeToken(chatId);
      const p = safeToken(peerKey);
      const bucket = this.readBucket(a, c, topicKey, p);
      if (!bucket || !bucket.stoppedUntilHuman) return false;
      if (bucket.pauseNoticeState !== 'sending') return false;
      if (fence?.pauseSeq !== undefined && bucket.pauseSeq !== fence.pauseSeq) return false;
      if (fence?.ownerId !== undefined && bucket.pauseNoticeOwner !== fence.ownerId) return false;
      if (fence?.token !== undefined && bucket.pauseNoticeToken !== fence.token) return false;
      bucket.pauseNoticeSent = true;
      bucket.pauseNoticeState = 'sent';
      bucket.pauseNoticeOwner = null;
      bucket.pauseNoticeToken = null;
      bucket.pauseNoticeClaimedAt = null;
      this.upsertBucket(bucket);
      return true;
    });
  }

  /**
   * Release pause-notice sending ownership when delivery was skipped (e.g.
   * ingress-gap backfill) or transiently failed / returned no receipt, while
   * keeping `stoppedUntilHuman = true` so the bot stays paused and delivers the
   * notice once on retry, restart recovery, or next live trigger.
   *
   * Fenced by `pauseNoticeState === 'sending'` plus optional `(pauseSeq, ownerId, token)`
   * so late errors from an earlier pause cycle or superseded send attempt can
   * NEVER overwrite or roll back a newer pause cycle!
   */
  rollbackPauseNotice(
    appId: string,
    chatId: string,
    topicKey: string,
    peerKey: string,
    fence?: PauseNoticeFence,
  ): boolean {
    return this.withWriteTransaction(() => {
      const a = safeToken(appId);
      const c = safeToken(chatId);
      const p = safeToken(peerKey);
      const bucket = this.readBucket(a, c, topicKey, p);
      if (!bucket || !bucket.stoppedUntilHuman) return false;
      if (bucket.pauseNoticeState !== 'sending') return false;
      if (fence?.pauseSeq !== undefined && bucket.pauseSeq !== fence.pauseSeq) return false;
      if (fence?.ownerId !== undefined && bucket.pauseNoticeOwner !== fence.ownerId) return false;
      if (fence?.token !== undefined && bucket.pauseNoticeToken !== fence.token) return false;
      bucket.pauseNoticeSent = false;
      bucket.pauseNoticeState = 'pending';
      bucket.pauseNoticeOwner = null;
      bucket.pauseNoticeToken = null;
      bucket.pauseNoticeClaimedAt = null;
      this.upsertBucket(bucket);
      return true;
    });
  }

  /**
   * Claim any pending or crash-orphaned outbound confirm cards and pause notices
   * for `appId` (called during daemon startup recovery).
   */
  claimPendingOutboundNotifications(input: {
    appId: string;
    ownerId?: string;
    now?: number;
    getPolicyMode?: (chatId: string) => BotRoundMode | undefined;
    getPolicyMaxRounds?: (chatId: string) => number | undefined;
    isOwnerAlive?: (ownerId: string, pid: number | null) => boolean;
  }): PendingOutboundNotification[] {
    const a = safeToken(input.appId);
    const ownerId = input.ownerId ?? DEFAULT_PROCESS_OWNER_ID;
    const now = input.now ?? Date.now();
    return this.withWriteTransaction(() => {
      this.registerOwner(ownerId, now);
      const rows = this.stmt(`
        SELECT * FROM bot_round_buckets
        WHERE app_id = ?
          AND (
            (pending_nonce IS NOT NULL AND pending_card_state IN ('pending', 'sending', 'coalesced'))
            OR (stopped_until_human = 1 AND pause_notice_state IN ('pending', 'sending'))
          )
      `).all(a) as BucketRow[];

      const out: PendingOutboundNotification[] = [];
      for (const raw of rows) {
        const bucket = rowToBucket(raw);
        const liveMode = input.getPolicyMode?.(bucket.chatId);

        // 1) Pending/orphaned/coalesced confirm card
        // NOTE: Switching `confirm -> unlimited` MUST NOT silently wipe unapproved
        // held messages; preserve pending confirm cards so a qualified human can
        // still explicitly confirm or stop them (only `pause` or 24h TTL clears).
        if (bucket.pendingNonce && (
          bucket.pendingCardState === 'pending'
          || bucket.pendingCardState === 'sending'
          || bucket.pendingCardState === 'coalesced'
        )) {
          const expired = bucket.pendingCreatedAt !== null && now - bucket.pendingCreatedAt >= BOT_ROUND_PENDING_TTL_MS;
          if (expired || liveMode === 'pause') {
            this.clearPendingOnBucket(a, bucket);
            bucket.updatedAt = now;
            this.upsertBucket(bucket);
          } else {
            const peerSent = this.findActivePeerSentCard(bucket.peerAppId, a, bucket.chatId, bucket.topicKey, now);
            if (bucket.pendingCardState === 'coalesced' && peerSent) {
              // Sibling's card is still active; keep coalesced.
            } else {
              const ownedLive = bucket.pendingCardState === 'sending'
                && (
                  (bucket.pendingCardOwner === ownerId && bucket.pendingCardClaimedAt !== null && now - bucket.pendingCardClaimedAt < BOT_ROUND_NOTIFY_LEASE_MS)
                  || (bucket.pendingCardOwner !== ownerId && !this.isOwnerProvablyDead(bucket.pendingCardOwner, input))
                );
              if (!ownedLive) {
                if (peerSent) {
                  bucket.pendingCoalesced = true;
                  bucket.pendingCardState = 'coalesced';
                  bucket.pendingCardOwner = null;
                  bucket.pendingCardClaimedAt = null;
                  bucket.updatedAt = now;
                  this.upsertBucket(bucket);
                } else {
                  const countRow = this.stmt(
                    'SELECT COUNT(*) AS cnt, MIN(message_id) AS first_msg FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? AND approved = 0',
                  ).get(a, bucket.pendingNonce) as { cnt?: unknown; first_msg?: unknown } | undefined;
                  const heldCount = Number(countRow?.cnt ?? 0);
                  const targetMessageId = bucket.pendingCardTargetMessageId
                    ?? (typeof countRow?.first_msg === 'string' && countRow.first_msg ? countRow.first_msg : null);
                  if (!targetMessageId || heldCount === 0) {
                    this.clearPendingOnBucket(a, bucket);
                    bucket.updatedAt = now;
                    this.upsertBucket(bucket);
                  } else {
                    const livePolicyMax = input.getPolicyMaxRounds?.(bucket.chatId) ?? bucket.pendingMaxRounds ?? BOT_ROUND_DEFAULT_MAX_ROUNDS;
                    const storedStep = bucket.pendingMaxRounds ?? livePolicyMax;
                    const effectiveBudget = resolveEffectiveBotRoundBudget(bucket, {
                      mode: liveMode ?? 'confirm',
                      maxRounds: livePolicyMax,
                    });
                    const clampedStep = Math.max(1, Math.min(storedStep, livePolicyMax));
                    const continueStep = bucket.completedRounds < effectiveBudget
                      ? Math.max(1, Math.min(clampedStep, effectiveBudget - bucket.completedRounds))
                      : clampedStep;
                    bucket.pendingMaxRounds = continueStep;
                    bucket.pendingCardState = 'sending';
                    bucket.pendingCoalesced = false;
                    bucket.pendingCardOwner = ownerId;
                    bucket.pendingCardClaimedAt = now;
                    bucket.pendingCardTargetMessageId = targetMessageId;
                    bucket.updatedAt = now;
                    this.upsertBucket(bucket);
                    out.push({
                      kind: 'confirm_card',
                      chatId: bucket.chatId,
                      topicKey: bucket.topicKey,
                      peerKey: bucket.peerKey,
                      nonce: bucket.pendingNonce,
                      targetMessageId,
                      replyInThread: bucket.pendingCardReplyInThread,
                      peerName: bucket.pendingPeerName ?? undefined,
                      completedRounds: bucket.completedRounds,
                      budgetRounds: effectiveBudget,
                      continueStep,
                      heldCount: Math.max(1, heldCount),
                    });
                  }
                }
              }
            }
          }
        }

        // 2) Pending/orphaned pause notice
        if (bucket.stoppedUntilHuman && (bucket.pauseNoticeState === 'pending' || bucket.pauseNoticeState === 'sending')) {
          if (liveMode && liveMode !== 'pause') {
            this.clearPauseNoticeFields(bucket);
            bucket.updatedAt = now;
            this.upsertBucket(bucket);
          } else {
            const ownedLive = bucket.pauseNoticeState === 'sending'
              && (
                (bucket.pauseNoticeOwner === ownerId && bucket.pauseNoticeClaimedAt !== null && now - bucket.pauseNoticeClaimedAt < BOT_ROUND_NOTIFY_LEASE_MS)
                || (bucket.pauseNoticeOwner !== ownerId && !this.isOwnerProvablyDead(bucket.pauseNoticeOwner, input))
              );
            if (!ownedLive && bucket.pauseNoticeTargetMessageId) {
              if (bucket.pauseSeq <= 0) bucket.pauseSeq = this.nextTxSeq();
              const pauseNoticeToken = randomUUID();
              bucket.pauseNoticeState = 'sending';
              bucket.pauseNoticeSent = false;
              bucket.pauseNoticeOwner = ownerId;
              bucket.pauseNoticeToken = pauseNoticeToken;
              bucket.pauseNoticeClaimedAt = now;
              bucket.updatedAt = now;
              this.upsertBucket(bucket);
              out.push({
                kind: 'pause_notice',
                chatId: bucket.chatId,
                topicKey: bucket.topicKey,
                peerKey: bucket.peerKey,
                targetMessageId: bucket.pauseNoticeTargetMessageId,
                replyInThread: bucket.pauseNoticeReplyInThread,
                peerName: bucket.pauseNoticePeerName ?? undefined,
                limit: bucket.pauseNoticeLimit ?? bucket.budgetRounds ?? BOT_ROUND_DEFAULT_MAX_ROUNDS,
                pauseSeq: bucket.pauseSeq,
                ownerId,
                pauseNoticeToken,
              });
            }
          }
        }
      }
      return out;
    });
  }

  /**
   * Release an admitted in-flight bot turn that ended WITHOUT producing an
   * effective final reply (failed, aborted, closed, or dispatch error).
   *
   * Never increments `completed_rounds` and never inflates `budget_rounds`.
   */
  releaseAdmittedTurn(input: {
    appId: string;
    triggerMessageId: string;
    chatId?: string;
    topicKey?: string;
    now?: number;
  }): ReleaseAdmittedTurnResult {
    const appId = safeToken(input.appId);
    const triggerMessageId = safeToken(input.triggerMessageId);
    const expectedChatId = input.chatId ? safeToken(input.chatId, '') : '';
    const expectedTopicKey = input.topicKey?.trim() || '';
    const now = input.now ?? Date.now();
    if (!triggerMessageId || triggerMessageId === '-') {
      return { released: false, hasDeferredInFlight: false };
    }
    return this.withWriteTransaction(() => {
      const row = this.stmt(`
        SELECT chat_id, topic_key, peer_key, state
        FROM bot_round_admitted_turns
        WHERE app_id = ? AND trigger_message_id = ?
      `).get(appId, triggerMessageId) as {
        chat_id?: unknown;
        topic_key?: unknown;
        peer_key?: unknown;
        state?: unknown;
      } | undefined;
      if (!row || row.state !== 'in_flight') {
        return { released: false, hasDeferredInFlight: false };
      }
      const chatId = String(row.chat_id);
      const topicKey = String(row.topic_key);
      if (expectedChatId && chatId !== expectedChatId) {
        return { released: false, hasDeferredInFlight: false };
      }
      if (expectedTopicKey && topicKey !== expectedTopicKey) {
        return { released: false, hasDeferredInFlight: false };
      }
      const peerKey = String(row.peer_key);
      this.stmt(`
        UPDATE bot_round_admitted_turns
        SET state = 'released', settled_at = ?
        WHERE app_id = ? AND trigger_message_id = ? AND state = 'in_flight'
      `).run(now, appId, triggerMessageId);
      const hasDeferredInFlight = this.hasDeferredInFlightRows(appId, topicKey, peerKey)
        || this.hasConfirmOverflowRows(appId, topicKey, peerKey);
      return { released: true, chatId, topicKey, peerKey, hasDeferredInFlight };
    });
  }

  /**
   * On daemon startup, release ONLY `in_flight` turns whose owning process is
   * provably dead AND whose CLI/worker turn is not actively running/reattached.
   * Live owners are NEVER preempted, and surviving restored turns are adopted
   * to the restarted daemon owner so late replies still respect the budget.
   */
  releaseOrphanedInFlightTurns(input: {
    appId: string;
    ownerId?: string;
    now?: number;
    isTurnActive?: (triggerMessageId: string) => boolean | BotRoundTurnLiveness;
    isOwnerAlive?: (ownerId: string, pid: number | null) => boolean;
  }): Array<{ chatId: string; topicKey: string; peerKey: string }> {
    const appId = safeToken(input.appId);
    const ownerId = input.ownerId ?? DEFAULT_PROCESS_OWNER_ID;
    const now = input.now ?? Date.now();
    return this.withWriteTransaction(() => {
      this.registerOwner(ownerId, now);
      const inFlightRows = this.stmt(`
        SELECT trigger_message_id, owner_id, admitted_at
        FROM bot_round_admitted_turns
        WHERE app_id = ? AND state = 'in_flight'
      `).all(appId) as Array<{ trigger_message_id?: unknown; owner_id?: unknown; admitted_at?: unknown }>;

      for (const row of inFlightRows) {
        const triggerId = String(row.trigger_message_id ?? '');
        const rowOwnerId = typeof row.owner_id === 'string' && row.owner_id ? row.owner_id : null;
        const turnState = normalizeTurnLiveness(input.isTurnActive ? input.isTurnActive(triggerId) : undefined);
        const ownerDead = this.isOwnerProvablyDead(rowOwnerId, input);
        if (turnState === 'active') {
          // Surviving worker turn (e.g., reattached after daemon restart) -> adopt, NEVER release!
          if (rowOwnerId !== ownerId && ownerDead) {
            this.stmt(`
              UPDATE bot_round_admitted_turns
              SET owner_id = ?, heartbeat_at = ?
              WHERE app_id = ? AND trigger_message_id = ? AND state = 'in_flight'
            `).run(ownerId, now, appId, triggerId);
          }
          continue;
        }
        if (turnState === 'terminated' || ownerDead) {
          this.stmt(`
            UPDATE bot_round_admitted_turns
            SET state = 'released', settled_at = ?
            WHERE app_id = ? AND trigger_message_id = ? AND state = 'in_flight'
          `).run(now, appId, triggerId);
        }
      }

      const deferredBuckets = this.stmt(`
        SELECT DISTINCT chat_id, topic_key, peer_key
        FROM bot_round_held_messages
        WHERE app_id = ? AND approved = 0 AND wait_kind IN ('in_flight', 'confirm_overflow')
      `).all(appId) as Array<{ chat_id?: unknown; topic_key?: unknown; peer_key?: unknown }>;

      return deferredBuckets.map(r => ({
        chatId: String(r.chat_id ?? ''),
        topicKey: String(r.topic_key ?? ''),
        peerKey: String(r.peer_key ?? ''),
      })).filter(b => b.chatId && b.topicKey && b.peerKey);
    });
  }

  /**
   * Evaluate deferred burst triggers (`wait_kind = 'in_flight'`) and preserved
   * unapproved excess messages (`wait_kind = 'confirm_overflow'`) once a turn
   * completes, releases without reply, or on boot.
   *
   * - `in_flight` rows may be promoted up to free budget slots when under budget.
   * - `confirm_overflow` rows are NEVER auto-promoted to replay without explicit
   *   human confirmation (neither under budget nor after switching to `unlimited`);
   *   once `completedRounds >= effectiveBudget` (or in `unlimited` mode) with no
   *   active pending card, they surface a new confirm card in strict FIFO order.
   */
  promoteDeferredInFlight(input: {
    appId: string;
    chatId: string;
    topicKey: string;
    peerKey: string;
    policy: ResolvedBotRoundPolicy;
    ownerId?: string;
    now?: number;
    isTurnActive?: (triggerMessageId: string) => boolean | BotRoundTurnLiveness;
    isOwnerAlive?: (ownerId: string, pid: number | null) => boolean;
  }): PromoteDeferredInFlightResult {
    const appId = safeToken(input.appId);
    const chatId = safeToken(input.chatId);
    const topicKey = input.topicKey;
    const peerKey = safeToken(input.peerKey);
    const ownerId = input.ownerId ?? DEFAULT_PROCESS_OWNER_ID;
    const now = input.now ?? Date.now();
    const deferredNonce = deferredInFlightNonce(topicKey, peerKey);
    const overflowNonce = confirmOverflowNonce(topicKey, peerKey);

    return this.withWriteTransaction(() => {
      this.registerOwner(ownerId, now);
      const bucket = this.readBucket(appId, chatId, topicKey, peerKey)
        ?? this.emptyBucket(appId, chatId, topicKey, peerKey, now);

      type QueuedRow = {
        messageId: string;
        payloadJson: string;
        heldAt: number;
        heldSeq: number;
        replyInThread: boolean;
        peerName?: string;
      };
      const loadValidRows = (sourceNonce: string, waitKind: 'in_flight' | 'confirm_overflow'): QueuedRow[] => {
        const rawRows = this.stmt(`
          SELECT message_id, payload_json, held_at, held_seq, reply_in_thread, peer_name
          FROM bot_round_held_messages
          WHERE app_id = ? AND nonce = ? AND approved = 0 AND wait_kind = ?
          ORDER BY held_seq ASC, held_at ASC, seq ASC
        `).all(appId, sourceNonce, waitKind) as Array<Record<string, unknown>>;
        const out: QueuedRow[] = [];
        for (const row of rawRows) {
          const msgId = String(row.message_id ?? '');
          const heldAt = Number(row.held_at) || 0;
          const heldSeq = Number(row.held_seq) || 0;
          const expired = now - heldAt >= BOT_ROUND_PENDING_TTL_MS || isBeforeHumanReset(heldSeq, heldAt, bucket);
          const alreadyActive = Boolean(this.stmt(
            "SELECT 1 FROM bot_round_admitted_turns WHERE app_id = ? AND trigger_message_id = ? AND state IN ('in_flight', 'completed')",
          ).get(appId, msgId)) || Boolean(this.stmt(
            'SELECT 1 FROM bot_round_completed_turns WHERE app_id = ? AND trigger_message_id = ?',
          ).get(appId, msgId));
          if (expired || alreadyActive || typeof row.payload_json !== 'string') {
            this.stmt('DELETE FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? AND message_id = ?')
              .run(appId, sourceNonce, msgId);
            continue;
          }
          out.push({
            messageId: msgId,
            payloadJson: row.payload_json,
            heldAt,
            heldSeq,
            replyInThread: Number(row.reply_in_thread) !== 0,
            peerName: typeof row.peer_name === 'string' && row.peer_name ? row.peer_name : undefined,
          });
        }
        return out;
      };

      const validOverflow = loadValidRows(overflowNonce, 'confirm_overflow');
      const validInFlight = loadValidRows(deferredNonce, 'in_flight');
      if (validOverflow.length === 0 && validInFlight.length === 0) return { kind: 'none' };

      if (bucket.stoppedUntilHuman) {
        this.stmt('DELETE FROM bot_round_held_messages WHERE app_id = ? AND nonce IN (?, ?) AND approved = 0')
          .run(appId, deferredNonce, overflowNonce);
        return { kind: 'none' };
      }

      const promoteQueuedForReplay = (
        items: Array<{ sourceNonce: string; row: QueuedRow }>,
      ): PromoteDeferredInFlightResult => {
        const replayNonce = `in_flight_replay:${randomUUID()}`;
        let seq = 0;
        for (const { sourceNonce, row: r } of items) {
          seq += 1;
          this.stmt(`
            INSERT INTO bot_round_held_messages (
              app_id, nonce, message_id, seq, chat_id, topic_key, peer_key, payload_json,
              held_at, held_seq, wait_kind, reply_in_thread, peer_name,
              approved, approved_at, is_local_approval
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirm', ?, ?, 1, ?, 1)
          `).run(
            appId, replayNonce, r.messageId, seq, chatId, topicKey, peerKey, r.payloadJson,
            r.heldAt, r.heldSeq, r.replyInThread ? 1 : 0, r.peerName ?? null, now,
          );
          this.stmt('DELETE FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? AND message_id = ?')
            .run(appId, sourceNonce, r.messageId);
        }
        return { kind: 'replay', nonce: replayNonce, count: items.length };
      };
      const promoteInFlightForReplay = (rowsToPromote: QueuedRow[]): PromoteDeferredInFlightResult =>
        promoteQueuedForReplay(rowsToPromote.map(row => ({ sourceNonce: deferredNonce, row })));

      const emitConfirmCardForQueued = (
        effectiveBudget: number,
        first: QueuedRow,
        continueStepOverride?: number,
      ): PromoteDeferredInFlightResult => {
        if (
          bucket.pendingNonce !== null
          && bucket.pendingCreatedAt !== null
          && now - bucket.pendingCreatedAt >= BOT_ROUND_PENDING_TTL_MS
        ) {
          this.clearPendingOnBucket(appId, bucket);
        }
        const continueStep = continueStepOverride ?? bucket.pendingMaxRounds ?? (input.policy.maxRounds || BOT_ROUND_DEFAULT_MAX_ROUNDS);
        if (bucket.pendingNonce !== null) {
          this.absorbDeferredInFlightIntoNonce(appId, chatId, topicKey, peerKey, bucket.pendingNonce, bucket, now);
          bucket.updatedAt = now;
          this.upsertBucket(bucket);
          return { kind: 'held' };
        }
        const nonce = randomUUID();
        const coalesced = this.findActivePeerSentCard(bucket.peerAppId, appId, chatId, topicKey, now);
        const absorbed = this.absorbDeferredInFlightIntoNonce(appId, chatId, topicKey, peerKey, nonce, bucket, now);
        bucket.pendingNonce = nonce;
        bucket.pendingCardMessageId = null;
        bucket.pendingCreatedAt = now;
        bucket.pendingMaxRounds = continueStep;
        bucket.pendingPeerName = first.peerName ?? null;
        bucket.pendingCoalesced = coalesced;
        bucket.pendingCardState = coalesced ? 'coalesced' : 'sending';
        bucket.pendingCardOwner = coalesced ? null : ownerId;
        bucket.pendingCardClaimedAt = coalesced ? null : now;
        bucket.pendingCardTargetMessageId = first.messageId;
        bucket.pendingCardReplyInThread = first.replyInThread;
        bucket.updatedAt = now;
        this.upsertBucket(bucket);
        if (coalesced) return { kind: 'coalesced' };
        return {
          kind: 'confirm_card',
          chatId,
          topicKey,
          peerKey,
          nonce,
          targetMessageId: first.messageId,
          replyInThread: first.replyInThread,
          peerName: first.peerName,
          completedRounds: bucket.completedRounds,
          budgetRounds: effectiveBudget,
          continueStep,
          heldCount: Math.max(1, absorbed.moved),
        };
      };

      // Under `unlimited` mode: NEVER auto-replay unapproved `confirm_overflow` rows;
      // surface an explicit confirm card so a qualified human can confirm or stop them.
      if (input.policy.mode === 'unlimited') {
        if (validOverflow.length > 0) {
          const budget = bucket.budgetRounds ?? (input.policy.maxRounds || BOT_ROUND_DEFAULT_MAX_ROUNDS);
          return emitConfirmCardForQueued(budget, validOverflow[0]!);
        }
        if (validInFlight.length > 0) {
          return promoteInFlightForReplay(validInFlight);
        }
        return { kind: 'none' };
      }

      if (bucket.exemptUntilHuman) {
        const exemptItems = [
          ...validOverflow.map(row => ({ sourceNonce: overflowNonce, row })),
          ...validInFlight.map(row => ({ sourceNonce: deferredNonce, row })),
        ];
        if (exemptItems.length > 0) return promoteQueuedForReplay(exemptItems);
        return { kind: 'none' };
      }

      const effectiveBudget = resolveEffectiveBotRoundBudget(bucket, input.policy);
      const inFlight = this.countActiveInFlight(appId, chatId, topicKey, peerKey, bucket, now, input);
      const hasApprovedForBucket = this.hasApprovedHeldRowsForBucket(appId, chatId, topicKey, peerKey, now);
      let promoteUnderBudgetOverflowToPause = false;
      if (bucket.completedRounds + inFlight < effectiveBudget) {
        // Only `in_flight` burst rows can take free budget slots, and ONLY when
        // no older unapproved `confirm_overflow` rows or open confirm card sit
        // ahead of them; `confirm_overflow` rows MUST NEVER auto-replay without
        // explicit human confirmation!
        if (validInFlight.length > 0 && validOverflow.length === 0 && bucket.pendingNonce === null) {
          const slots = Math.max(1, effectiveBudget - (bucket.completedRounds + inFlight));
          return promoteInFlightForReplay(validInFlight.slice(0, slots));
        }
        // When ONLY unapproved `confirm_overflow` rows remain, NO turn is active
        // in-flight, and NO approved rows on this bucket are still pending replay,
        // surface an explicit confirmation card (or honor live `pause`) even while
        // `completedRounds < effectiveBudget`, so excess overflow messages are
        // never stranded waiting for brand-new traffic to exhaust the remaining budget.
        if (validOverflow.length > 0 && inFlight === 0 && !hasApprovedForBucket) {
          if (input.policy.mode === 'pause') {
            promoteUnderBudgetOverflowToPause = true;
          } else {
            const liveMaxRounds = input.policy.maxRounds || BOT_ROUND_DEFAULT_MAX_ROUNDS;
            const remainingBudget = Math.max(1, effectiveBudget - bucket.completedRounds);
            const underBudgetStep = Math.min(liveMaxRounds, remainingBudget);
            return emitConfirmCardForQueued(effectiveBudget, validOverflow[0]!, underBudgetStep);
          }
        } else {
          return { kind: 'still_waiting' };
        }
      }

      if (!promoteUnderBudgetOverflowToPause && bucket.completedRounds < effectiveBudget) {
        return { kind: 'still_waiting' };
      }

      // completedRounds >= effectiveBudget -> transition queued triggers to governance!
      const first = validOverflow[0] ?? validInFlight[0]!;
      if (input.policy.mode === 'pause') {
        this.stmt('DELETE FROM bot_round_held_messages WHERE app_id = ? AND nonce IN (?, ?) AND approved = 0')
          .run(appId, deferredNonce, overflowNonce);
        if (bucket.pendingNonce !== null) {
          this.clearPendingOnBucket(appId, bucket);
        }
        const pauseSeq = this.nextTxSeq();
        const needsNotice = bucket.pauseNoticeState !== 'sent';
        const pauseNoticeToken = needsNotice ? randomUUID() : undefined;
        bucket.stoppedUntilHuman = true;
        bucket.pauseSeq = pauseSeq;
        if (needsNotice) {
          bucket.pauseNoticeSent = false;
          bucket.pauseNoticeState = 'sending';
          bucket.pauseNoticeOwner = ownerId;
          bucket.pauseNoticeToken = pauseNoticeToken ?? null;
          bucket.pauseNoticeClaimedAt = now;
          bucket.pauseNoticeTargetMessageId = first.messageId;
          bucket.pauseNoticeReplyInThread = first.replyInThread;
          bucket.pauseNoticePeerName = first.peerName ?? null;
          bucket.pauseNoticeLimit = effectiveBudget;
        }
        bucket.updatedAt = now;
        this.upsertBucket(bucket);
        return needsNotice
          ? {
              kind: 'pause_notice',
              chatId,
              topicKey,
              peerKey,
              targetMessageId: first.messageId,
              replyInThread: first.replyInThread,
              peerName: first.peerName,
              limit: effectiveBudget,
              pauseSeq,
              ownerId,
              pauseNoticeToken: pauseNoticeToken!,
            }
          : { kind: 'none' };
      }

      // mode === 'confirm'
      return emitConfirmCardForQueued(effectiveBudget, first);
    });
  }

  /**
   * Non-destructively lease `approved = 1` held messages for `appId` (both local
   * self-approved rows and co-hosted peer approved rows) with strict at-most-once
   * active-owner fencing:
   *  - Never preempts an active lease held by THIS process or another LIVE owner
   *    (even if a slow delivery crosses the 30s lease interval).
   *  - Immediately reclaims rows whose prior owner is provably dead (graceful
   *    exit `closed_at`, OS `ESRCH`, Linux zombie, or verified PID reuse).
   *  - Enforces 24h TTL, `in_flight`/`completed` dedup, bucket stop/pause/reset,
   *    scoped co-hosted pair human resets, and live `evaluateRow` checks.
   */
  leaseApprovedHeldMessages(
    appId: string,
    nonce?: string,
    options?: LeaseApprovedHeldOptions,
  ): LeasedApprovedHeldMessage[] {
    const a = safeToken(appId);
    const now = options?.now ?? Date.now();
    const ownerId = options?.ownerId ?? DEFAULT_PROCESS_OWNER_ID;
    const maxCount = options?.limit && options.limit > 0 ? Math.trunc(options.limit) : Number.POSITIVE_INFINITY;
    const claimToken = randomUUID();

    return this.withWriteTransaction(() => {
      this.registerOwner(ownerId, now);
      const rows = nonce
        ? (this.stmt(`
            SELECT nonce, message_id, chat_id, topic_key, peer_key, payload_json, held_at, held_seq,
                   approved_at, approved_by_union_id, approved_action,
                   peer_prior_budget, peer_prior_policy_max_rounds, peer_prior_exempt, is_local_approval,
                   claim_token, claimed_at, claim_owner
            FROM bot_round_held_messages
            WHERE app_id = ? AND nonce = ? AND approved = 1
            ORDER BY seq ASC
          `).all(a, nonce) as Array<Record<string, unknown>>)
        : (this.stmt(`
            SELECT nonce, message_id, chat_id, topic_key, peer_key, payload_json, held_at, held_seq,
                   approved_at, approved_by_union_id, approved_action,
                   peer_prior_budget, peer_prior_policy_max_rounds, peer_prior_exempt, is_local_approval,
                   claim_token, claimed_at, claim_owner
            FROM bot_round_held_messages
            WHERE app_id = ? AND approved = 1
            ORDER BY held_at ASC, seq ASC
          `).all(a) as Array<Record<string, unknown>>);

      const deleteRow = (rowNonce: string, messageId: string): void => {
        this.stmt('DELETE FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? AND message_id = ? AND approved = 1')
          .run(a, rowNonce, messageId);
      };

      const leased: LeasedApprovedHeldMessage[] = [];
      for (const row of rows) {
        if (leased.length >= maxCount) break;
        const rowNonce = String(row.nonce ?? '');
        const messageId = String(row.message_id ?? '');
        if (options?.excludeKeys?.has(`${rowNonce}\0${messageId}`)) {
          continue;
        }
        const chatId = String(row.chat_id ?? '');
        const topicKey = String(row.topic_key ?? '');
        const peerKey = String(row.peer_key ?? '');
        const heldAt = Number(row.held_at) || 0;
        const heldSeq = Number(row.held_seq) || 0;
        const approvedAt = row.approved_at == null ? null : Number(row.approved_at);
        const approvedByUnionId = typeof row.approved_by_union_id === 'string' && row.approved_by_union_id
          ? row.approved_by_union_id
          : null;
        const rawAction = typeof row.approved_action === 'string' ? row.approved_action : null;
        const approvedAction: BotRoundConfirmAction | null = rawAction === 'continue' || rawAction === 'exempt' || rawAction === 'stop'
          ? rawAction
          : null;
        const peerPriorBudget = row.peer_prior_budget == null ? null : Number(row.peer_prior_budget);
        const peerPriorPolicyMaxRounds = row.peer_prior_policy_max_rounds == null ? null : Number(row.peer_prior_policy_max_rounds);
        const peerPriorExempt = row.peer_prior_exempt == null ? null : Number(row.peer_prior_exempt);
        const isLocalApproval = Number(row.is_local_approval) === 1;
        const existingToken = typeof row.claim_token === 'string' && row.claim_token ? row.claim_token : null;
        const existingOwner = typeof row.claim_owner === 'string' && row.claim_owner ? row.claim_owner : null;

        // Active lease fencing:
        //  1) If THIS process is actively awaiting delivery of `existingToken`, NEVER re-lease.
        //  2) If `existingOwner === ownerId` (still live in this process and not released/ACKed), NEVER preempt.
        //  3) If `existingOwner !== ownerId`, reclaim ONLY when `existingOwner` is provably dead!
        if (existingToken) {
          if (activeDeliveryTokensByKey.get(this.deliveryKey(a, rowNonce, messageId)) === existingToken) {
            continue;
          }
          if (existingOwner === ownerId) {
            continue;
          }
          if (!this.isOwnerProvablyDead(existingOwner, options)) {
            continue;
          }
        }

        if (typeof row.payload_json !== 'string') {
          deleteRow(rowNonce, messageId);
          continue;
        }
        let payload: unknown;
        try {
          payload = JSON.parse(row.payload_json);
        } catch {
          deleteRow(rowNonce, messageId);
          continue;
        }

        // Reject rows expired past 24h TTL.
        if (
          now - heldAt >= BOT_ROUND_PENDING_TTL_MS
          || (approvedAt !== null && now - approvedAt >= BOT_ROUND_PENDING_TTL_MS)
        ) {
          deleteRow(rowNonce, messageId);
          continue;
        }

        // Strict at-most-once deduplication against active in_flight/completed ledgers.
        // Note: a `'released'` row (failed before delivery) does NOT block retry.
        const alreadyActive = this.stmt(
          "SELECT 1 FROM bot_round_admitted_turns WHERE app_id = ? AND trigger_message_id = ? AND state IN ('in_flight', 'completed')",
        ).get(a, messageId);
        const alreadyCompleted = this.stmt(
          'SELECT 1 FROM bot_round_completed_turns WHERE app_id = ? AND trigger_message_id = ?',
        ).get(a, messageId);
        if (alreadyActive || alreadyCompleted) {
          deleteRow(rowNonce, messageId);
          continue;
        }

        // Reject rows whose bucket is missing, stopped/paused, or reset by a human after hold.
        const bucket = this.readBucket(a, chatId, topicKey, peerKey);
        if (!bucket || bucket.stoppedUntilHuman || isBeforeHumanReset(heldSeq, heldAt, bucket)) {
          deleteRow(rowNonce, messageId);
          continue;
        }

        // Check scoped co-hosted pair human reset (e.g., authorized human spoke on
        // online peer A in this exact (chatId, topicKey) while this bot B was offline).
        const pairReset = this.findAuthorizedPairResetAfter(
          bucket.peerAppId,
          a,
          chatId,
          topicKey,
          heldSeq,
          heldAt,
          options?.isPairResetAuthorized,
        );
        if (pairReset) {
          this.applyPairResetToBucket(a, bucket, pairReset.resetSeq, pairReset.resetAt, now);
          deleteRow(rowNonce, messageId);
          continue;
        }

        const meta: ApprovedHeldMessageMeta = {
          appId: a,
          nonce: rowNonce,
          messageId,
          chatId,
          topicKey,
          peerKey,
          heldAt,
          heldSeq,
          approvedAt,
          approvedByUnionId,
          approvedAction,
          isLocalApproval,
          payload,
        };

        const decision: ApprovedHeldMessageDecision = options?.evaluateRow
          ? options.evaluateRow(meta)
          : 'allow';

        if (decision === 'defer') continue;

        if (decision === 'drop_and_revert_grant') {
          deleteRow(rowNonce, messageId);
          if (!isLocalApproval && approvedAt !== null && bucket.updatedAt === approvedAt) {
            bucket.budgetRounds = peerPriorBudget;
            bucket.budgetPolicyMaxRounds = peerPriorPolicyMaxRounds;
            if (peerPriorExempt !== null) {
              bucket.exemptUntilHuman = peerPriorExempt === 1;
            }
            bucket.updatedAt = now;
            this.upsertBucket(bucket);
          }
          continue;
        }
        if (decision === 'drop') {
          deleteRow(rowNonce, messageId);
          continue;
        }

        // Ensure pre-migration or externally seeded approved rows also carry an
        // immutable watermark before leasing so any intervening human reset
        // between lease and final admission is always detected.
        this.recordReplayWatermark(a, messageId, chatId, topicKey, peerKey, heldAt, heldSeq, now);

        // Acquire durable lease without deleting!
        this.stmt(`
          UPDATE bot_round_held_messages
          SET claim_token = ?, claimed_at = ?, claim_owner = ?
          WHERE app_id = ? AND nonce = ? AND message_id = ? AND approved = 1
        `).run(claimToken, now, ownerId, a, rowNonce, messageId);

        leased.push({
          nonce: rowNonce,
          messageId,
          claimToken,
          payload,
          meta,
        });
      }
      return leased;
    });
  }

  /** Heartbeat-renew an active approved delivery lease while slow delivery is still executing. */
  renewApprovedHeldMessageLease(
    appId: string,
    nonce: string,
    messageId: string,
    claimToken: string,
    now = Date.now(),
    ownerId?: string,
  ): boolean {
    const a = safeToken(appId);
    return this.withWriteTransaction(() => {
      const res = this.stmt(`
        UPDATE bot_round_held_messages
        SET claimed_at = ?
        WHERE app_id = ? AND nonce = ? AND message_id = ? AND approved = 1 AND claim_token = ?
      `).run(now, a, nonce, messageId, claimToken);
      const updated = Number((res as { changes?: unknown })?.changes ?? 0) > 0;
      if (updated && ownerId) {
        this.stmt('UPDATE bot_round_owners SET heartbeat_at = MAX(heartbeat_at, ?) WHERE owner_id = ?')
          .run(now, ownerId);
      }
      return updated;
    });
  }

  /** Permanently remove an approved held row ONLY after durable acceptance/delivery succeeded. */
  ackApprovedHeldMessage(appId: string, nonce: string, messageId: string, claimToken: string): boolean {
    const a = safeToken(appId);
    return this.withWriteTransaction(() => {
      const res = this.stmt(`
        DELETE FROM bot_round_held_messages
        WHERE app_id = ? AND nonce = ? AND message_id = ? AND approved = 1 AND claim_token = ?
      `).run(a, nonce, messageId, claimToken);
      return Number((res as { changes?: unknown })?.changes ?? 0) > 0;
    });
  }

  /** Release an active delivery lease after a failed replay attempt so retries/restarts can reclaim it. */
  releaseApprovedHeldMessageClaim(appId: string, nonce: string, messageId: string, claimToken: string): boolean {
    const a = safeToken(appId);
    return this.withWriteTransaction(() => {
      const res = this.stmt(`
        UPDATE bot_round_held_messages
        SET claim_token = NULL, claimed_at = NULL, claim_owner = NULL
        WHERE app_id = ? AND nonce = ? AND message_id = ? AND approved = 1 AND claim_token = ?
      `).run(a, nonce, messageId, claimToken);
      return Number((res as { changes?: unknown })?.changes ?? 0) > 0;
    });
  }

  /**
   * Record that an admitted bot-triggered turn produced an effective final reply.
   *
   * Idempotent by `(appId, triggerMessageId)`: duplicate final deliveries,
   * retries, or progress updates never double-count. Turns admitted before the
   * last human reset (compared by monotonic transaction sequence) are retired
   * without polluting the new cycle.
   */
  recordEffectiveReply(input: {
    appId: string;
    triggerMessageId: string;
    replyMessageId: string;
    now?: number;
  }): RecordEffectiveReplyResult {
    const appId = safeToken(input.appId);
    const triggerMessageId = safeToken(input.triggerMessageId);
    const replyMessageId = safeToken(input.replyMessageId);
    const now = input.now ?? Date.now();
    if (!triggerMessageId || triggerMessageId === '-' || !replyMessageId || replyMessageId === '-') {
      return { recorded: false, reason: 'not_tracked' };
    }

    return this.withWriteTransaction(() => {
      const already = this.stmt(
        'SELECT 1 FROM bot_round_completed_turns WHERE app_id = ? AND trigger_message_id = ?',
      ).get(appId, triggerMessageId);
      if (already) {
        return { recorded: false, reason: 'already_recorded' };
      }

      const admitted = this.stmt(`
        SELECT chat_id, topic_key, peer_key, admitted_at, admitted_seq
        FROM bot_round_admitted_turns
        WHERE app_id = ? AND trigger_message_id = ?
      `).get(appId, triggerMessageId) as {
        chat_id?: unknown;
        topic_key?: unknown;
        peer_key?: unknown;
        admitted_at?: unknown;
        admitted_seq?: unknown;
      } | null | undefined;
      if (!admitted) {
        return { recorded: false, reason: 'not_tracked' };
      }

      const chatId = String(admitted.chat_id);
      const topicKey = String(admitted.topic_key);
      const peerKey = String(admitted.peer_key);
      const admittedAt = Number(admitted.admitted_at) || 0;
      const admittedSeq = Number(admitted.admitted_seq) || 0;

      const bucket = this.readBucket(appId, chatId, topicKey, peerKey)
        ?? this.emptyBucket(appId, chatId, topicKey, peerKey, now);

      this.stmt(`
        UPDATE bot_round_admitted_turns
        SET state = 'completed', settled_at = ?
        WHERE app_id = ? AND trigger_message_id = ?
      `).run(now, appId, triggerMessageId);

      this.stmt(`
        INSERT INTO bot_round_completed_turns (
          app_id, trigger_message_id, chat_id, topic_key, peer_key, reply_message_id, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(appId, triggerMessageId, chatId, topicKey, peerKey, replyMessageId, now);

      if (isBeforeHumanReset(admittedSeq, admittedAt, bucket)) {
        const hasDeferredInFlight = this.hasDeferredInFlightRows(appId, topicKey, peerKey);
        return {
          recorded: false,
          reason: 'stale_before_human_reset',
          completedRounds: bucket.completedRounds,
          chatId,
          topicKey,
          peerKey,
          hasDeferredInFlight,
        };
      }

      bucket.completedRounds += 1;
      bucket.updatedAt = now;
      this.upsertBucket(bucket);
      const hasDeferredInFlight = this.hasDeferredInFlightRows(appId, topicKey, peerKey)
        || this.hasConfirmOverflowRows(appId, topicKey, peerKey);
      return {
        recorded: true,
        reason: 'recorded',
        completedRounds: bucket.completedRounds,
        chatId,
        topicKey,
        peerKey,
        hasDeferredInFlight,
      };
    });
  }

  /**
   * Atomically verify nonce + card message id + TTL, consume the pending card,
   * apply the chosen action (`continue` / `exempt` / `stop`), and mark kept
   * local AND co-hosted peer held rows as `approved = 1` WITHOUT deleting them
   * prematurely. Any excess unapproved rows beyond `+N` on `continue` are
   * preserved in exact FIFO order (`wait_kind = 'confirm_overflow'`) for
   * subsequent human confirmation. Switching `confirm -> unlimited` keeps
   * existing confirm cards actionable by qualified humans while `pause` still
   * fails closed.
   */
  resolveConfirmAction(input: {
    appId: string;
    chatId: string;
    topicKey: string;
    peerKey: string;
    nonce: string;
    action: BotRoundConfirmAction;
    cardMessageId?: string;
    /** Live resolved policy mode for this (appId, chatId); `'pause'` fails closed while `'unlimited'` keeps explicit human settlement available. */
    currentPolicyMode?: BotRoundMode;
    /** Live resolved `maxRounds` for this (appId, chatId) so Continue anchors its grant to the live configured limit. */
    currentPolicyMaxRounds?: number;
    /** Tenant-scoped union_id of the human who clicked the card (persisted on approved rows for live re-validation). */
    operatorUnionId?: string;
    /** Co-hosted peer bots in this chat for which the clicking human is also authorized. */
    coHostedPeers?: CoHostedPeerPolicy[];
    now?: number;
  }): ResolveBotRoundConfirmResult {
    const appId = safeToken(input.appId);
    const chatId = safeToken(input.chatId);
    const peerKey = safeToken(input.peerKey);
    const now = input.now ?? Date.now();

    return this.withWriteTransaction(() => {
      const bucket = this.readBucket(appId, chatId, input.topicKey, peerKey);
      if (!bucket || !bucket.pendingNonce) {
        return { ok: false, reason: 'not_found' };
      }
      if (bucket.pendingNonce !== input.nonce) {
        return { ok: false, reason: 'nonce_mismatch' };
      }
      // Fail closed on card binding: BOTH a persisted sent card message_id AND
      // a matching non-empty callback message_id are strictly required! Never
      // settle while sending/pending/coalesced or when callback ID is missing,
      // and never delete held rows so legitimate retry/delivery can proceed.
      const persistedCardId = bucket.pendingCardMessageId?.trim() ?? '';
      const callbackCardId = typeof input.cardMessageId === 'string' ? input.cardMessageId.trim() : '';
      if (bucket.pendingCardState !== 'sent' || !persistedCardId) {
        return { ok: false, reason: 'card_not_bound' };
      }
      if (!callbackCardId || persistedCardId !== callbackCardId) {
        return { ok: false, reason: 'card_mismatch' };
      }
      // Stricter `pause` rejects stale confirm cards; `unlimited` keeps them
      // explicitly settleable (confirm or stop) by a qualified human!
      if (input.currentPolicyMode === 'pause') {
        this.clearPendingOnBucket(appId, bucket);
        bucket.updatedAt = now;
        this.upsertBucket(bucket);
        return { ok: false, reason: 'policy_changed' };
      }
      if (
        bucket.pendingCreatedAt !== null
        && now - bucket.pendingCreatedAt >= BOT_ROUND_PENDING_TTL_MS
      ) {
        this.clearPendingOnBucket(appId, bucket);
        bucket.updatedAt = now;
        this.upsertBucket(bucket);
        return { ok: false, reason: 'expired' };
      }

      const step = bucket.pendingMaxRounds ?? BOT_ROUND_DEFAULT_MAX_ROUNDS;
      const livePolicyMax = input.currentPolicyMaxRounds ?? step;
      const effectiveContinueStep = Math.max(1, Math.min(step, livePolicyMax));
      const peerName = bucket.pendingPeerName ?? undefined;
      const approvedByUnionId = typeof input.operatorUnionId === 'string' && input.operatorUnionId.trim()
        ? input.operatorUnionId.trim()
        : null;

      let localHeldCount = 0;
      let localOverflowCount = 0;
      if (input.action === 'stop') {
        this.stmt('DELETE FROM bot_round_held_messages WHERE app_id = ? AND nonce IN (?, ?, ?) AND approved = 0')
          .run(appId, input.nonce, deferredInFlightNonce(input.topicKey, peerKey), confirmOverflowNonce(input.topicKey, peerKey));
      } else {
        // On `exempt`, absorb any previously preserved confirm_overflow rows too!
        if (input.action === 'exempt') {
          this.absorbQueuedKindIntoNonce(
            appId, confirmOverflowNonce(input.topicKey, peerKey), 'confirm_overflow',
            chatId, input.topicKey, peerKey, input.nonce, bucket, now,
          );
        }
        const localIds = this.stmt(`
          SELECT message_id FROM bot_round_held_messages
          WHERE app_id = ? AND nonce = ? AND approved = 0
          ORDER BY held_seq ASC, held_at ASC, seq ASC
        `).all(appId, input.nonce) as Array<{ message_id?: unknown }>;
        const orderedIds = localIds.map(r => String(r.message_id ?? '')).filter(Boolean);
        const cap = input.action === 'continue' ? effectiveContinueStep : BOT_ROUND_MAX_HELD_MESSAGES;
        const keepLocalIds = orderedIds.slice(0, cap);
        const overflowLocalIds = orderedIds.slice(cap);

        // Preserve excess unapproved rows in exact FIFO order instead of deleting them!
        if (overflowLocalIds.length > 0) {
          localOverflowCount = this.moveRowsToConfirmOverflow(
            appId, input.nonce, chatId, input.topicKey, peerKey, overflowLocalIds, bucket, now,
          );
        }
        if (keepLocalIds.length > 0) {
          for (const keepId of keepLocalIds) {
            this.stmt(`
              UPDATE bot_round_held_messages
              SET approved = 1,
                  approved_at = ?,
                  approved_by_union_id = ?,
                  approved_action = ?,
                  is_local_approval = 1,
                  wait_kind = 'confirm',
                  claim_token = NULL,
                  claimed_at = NULL,
                  claim_owner = NULL
              WHERE app_id = ? AND nonce = ? AND message_id = ? AND approved = 0
            `).run(now, approvedByUnionId, input.action, appId, input.nonce, keepId);
          }
          localHeldCount = keepLocalIds.length;
        }
      }

      this.clearPendingFields(bucket);
      bucket.updatedAt = now;

      const syncCoHostedPeers = (): Array<{ appId: string; nonce: string }> => {
        const peerReplayTargets: Array<{ appId: string; nonce: string }> = [];
        if (!input.coHostedPeers || input.coHostedPeers.length === 0) return peerReplayTargets;
        const targetPeerAppId = bucket.peerAppId ? safeToken(bucket.peerAppId, '') : '';
        if (!targetPeerAppId || targetPeerAppId === appId) return peerReplayTargets;
        const peer = input.coHostedPeers.find(p => safeToken(p.appId, '') === targetPeerAppId);
        if (!peer) return peerReplayTargets;

        const peerAppId = targetPeerAppId;
        const peerRows = this.stmt(`
          SELECT * FROM bot_round_buckets
          WHERE app_id = ? AND chat_id = ? AND topic_key = ?
            AND peer_app_id = ?
        `).all(peerAppId, chatId, input.topicKey, appId) as BucketRow[];
        for (const rawRow of peerRows) {
          const peerBucket = rowToBucket(rawRow);
          const peerBudget = resolveEffectiveBotRoundBudget(peerBucket, { mode: peer.mode, maxRounds: peer.maxRounds });
          const priorBudget = peerBucket.budgetRounds;
          const priorPolicyMaxRounds = peerBucket.budgetPolicyMaxRounds;
          const priorExempt = peerBucket.exemptUntilHuman ? 1 : 0;
          const hasPending = peerBucket.pendingNonce !== null;
          // Under peer.mode === 'unlimited', ONLY settle an existing unapproved pending card!
          if (peer.mode === 'unlimited' && !hasPending) continue;
          const nearOrAtLimit = peerBucket.completedRounds >= Math.max(1, peerBudget - 1);
          const participated = peerBucket.completedRounds > 0 || hasPending;
          if (!participated) continue;

          const peerLiveMax = peer.maxRounds || BOT_ROUND_DEFAULT_MAX_ROUNDS;
          const peerCardStep = hasPending && peerBucket.pendingMaxRounds !== null
            ? peerBucket.pendingMaxRounds
            : Number.POSITIVE_INFINITY;
          let peerStep = Math.max(1, Math.min(effectiveContinueStep, peerLiveMax, peerCardStep));
          if (input.action === 'continue') {
            if (peer.mode === 'pause') continue;
            if (peer.mode === 'confirm' && !nearOrAtLimit && !hasPending) continue;
            if (peer.mode === 'confirm') {
              peerBucket.budgetRounds = Math.max(peerBudget, peerBucket.completedRounds + peerStep);
              peerBucket.budgetPolicyMaxRounds = peerLiveMax;
            }
            peerBucket.stoppedUntilHuman = false;
            this.clearPauseNoticeFields(peerBucket);
          } else if (input.action === 'exempt') {
            if (peer.mode === 'pause') continue;
            if (peer.mode === 'confirm') {
              peerBucket.exemptUntilHuman = true;
            }
            peerBucket.stoppedUntilHuman = false;
            this.clearPauseNoticeFields(peerBucket);
            peerStep = BOT_ROUND_MAX_HELD_MESSAGES;
          } else {
            // Explicit Stop ALWAYS stops this topic until a qualified human
            // speaks (even when policy was hot-switched to `unlimited`)!
            peerBucket.stoppedUntilHuman = true;
            peerBucket.pauseNoticeSent = true;
            peerBucket.pauseNoticeState = 'sent';
            peerBucket.pauseNoticeOwner = null;
            peerBucket.pauseNoticeToken = null;
            peerBucket.pauseNoticeClaimedAt = null;
          }

          if (hasPending && peerBucket.pendingNonce) {
            const peerNonce = peerBucket.pendingNonce;
            if (input.action === 'stop') {
              this.stmt('DELETE FROM bot_round_held_messages WHERE app_id = ? AND nonce IN (?, ?, ?) AND approved = 0')
                .run(peerAppId, peerNonce, deferredInFlightNonce(input.topicKey, peerBucket.peerKey), confirmOverflowNonce(input.topicKey, peerBucket.peerKey));
            } else {
              if (input.action === 'exempt') {
                this.absorbQueuedKindIntoNonce(
                  peerAppId, confirmOverflowNonce(input.topicKey, peerBucket.peerKey), 'confirm_overflow',
                  chatId, input.topicKey, peerBucket.peerKey, peerNonce, peerBucket, now,
                );
              }
              const pIds = this.stmt(`
                SELECT message_id FROM bot_round_held_messages
                WHERE app_id = ? AND nonce = ? AND approved = 0
                ORDER BY held_seq ASC, held_at ASC, seq ASC
              `).all(peerAppId, peerNonce) as Array<{ message_id?: unknown }>;
              const orderedPeerIds = pIds.map(r => String(r.message_id ?? '')).filter(Boolean);
              const peerCap = input.action === 'continue' ? Math.max(1, peerStep) : BOT_ROUND_MAX_HELD_MESSAGES;
              const keepIds = orderedPeerIds.slice(0, peerCap);
              const overflowPeerIds = orderedPeerIds.slice(peerCap);
              if (overflowPeerIds.length > 0) {
                this.moveRowsToConfirmOverflow(
                  peerAppId, peerNonce, chatId, input.topicKey, peerBucket.peerKey, overflowPeerIds, peerBucket, now,
                );
              }
              if (keepIds.length > 0) {
                for (const keepPeerId of keepIds) {
                  this.stmt(`
                    UPDATE bot_round_held_messages
                    SET approved = 1,
                        approved_at = ?,
                        approved_by_union_id = ?,
                        approved_action = ?,
                        peer_prior_budget = ?,
                        peer_prior_policy_max_rounds = ?,
                        peer_prior_exempt = ?,
                        is_local_approval = 0,
                        wait_kind = 'confirm',
                        claim_token = NULL,
                        claimed_at = NULL,
                        claim_owner = NULL
                    WHERE app_id = ? AND nonce = ? AND message_id = ? AND approved = 0
                  `).run(now, approvedByUnionId, input.action, priorBudget, priorPolicyMaxRounds, priorExempt, peerAppId, peerNonce, keepPeerId);
                }
                peerReplayTargets.push({ appId: peerAppId, nonce: peerNonce });
              }
            }
            this.clearPendingFields(peerBucket);
          }
          peerBucket.updatedAt = now;
          this.upsertBucket(peerBucket);
        }
        return peerReplayTargets;
      };

      if (input.action === 'continue') {
        const currentEffective = resolveEffectiveBotRoundBudget(bucket, {
          mode: input.currentPolicyMode ?? 'confirm',
          maxRounds: livePolicyMax,
        });
        // Grant strictly the explicitly approved effective step (`effectiveContinueStep`,
        // bounded by BOTH the old card's displayed step and any lower live `maxRounds`),
        // without inflating an under-budget overflow card past its remaining budget.
        const newBudget = Math.max(currentEffective, bucket.completedRounds + effectiveContinueStep);
        if (input.currentPolicyMode !== 'unlimited') {
          bucket.budgetRounds = newBudget;
          bucket.budgetPolicyMaxRounds = livePolicyMax;
        }
        bucket.stoppedUntilHuman = false;
        this.clearPauseNoticeFields(bucket);
        this.upsertBucket(bucket);
        const peerReplayTargets = syncCoHostedPeers();
        return {
          ok: true,
          action: 'continue',
          completedRounds: bucket.completedRounds,
          newBudget,
          continueStep: effectiveContinueStep,
          peerName,
          ...(localHeldCount > 0 ? { localNonce: input.nonce } : {}),
          localHeldCount,
          localOverflowCount,
          ...(peerReplayTargets.length > 0 ? { peerReplayTargets } : {}),
        };
      }

      if (input.action === 'exempt') {
        if (input.currentPolicyMode !== 'unlimited') {
          bucket.exemptUntilHuman = true;
        }
        bucket.stoppedUntilHuman = false;
        this.clearPauseNoticeFields(bucket);
        this.upsertBucket(bucket);
        const peerReplayTargets = syncCoHostedPeers();
        return {
          ok: true,
          action: 'exempt',
          completedRounds: bucket.completedRounds,
          peerName,
          ...(localHeldCount > 0 ? { localNonce: input.nonce } : {}),
          localHeldCount,
          localOverflowCount,
          ...(peerReplayTargets.length > 0 ? { peerReplayTargets } : {}),
        };
      }

      // action === 'stop'
      // Explicit Stop ALWAYS stops automated bot-to-bot replies in this exact
      // topic until a qualified human speaks (even after switching `confirm ->
      // unlimited`), keeping the result card ("stopped until human speaks")
      // 100% consistent with runtime enforcement.
      bucket.stoppedUntilHuman = true;
      bucket.pauseNoticeSent = true;
      bucket.pauseNoticeState = 'sent';
      bucket.pauseNoticeOwner = null;
      bucket.pauseNoticeToken = null;
      bucket.pauseNoticeClaimedAt = null;
      this.upsertBucket(bucket);
      syncCoHostedPeers();
      return {
        ok: true,
        action: 'stop',
        completedRounds: bucket.completedRounds,
        peerName,
        localHeldCount: 0,
        localOverflowCount: 0,
      };
    });
  }

  /**
   * Reset all bot-round counters, pending cards, held messages, and pause/stop
   * flags in `(appId, chatId, topicKey)` when a trusted human sends a normal
   * message in that topic. Other topics and chats are completely untouched.
   *
   * Also records a strictly scoped pair-reset watermark in
   * `bot_round_pair_human_resets` for exact participating co-hosted peers in
   * `(chatId, topicKey)` so an offline peer that missed this Feishu event
   * invalidates pre-reset stale messages upon restart (after verifying the human
   * is authorized on that peer).
   */
  resetTopicOnHumanMessage(input: {
    appId: string;
    chatId: string;
    rootId: string | undefined;
    humanUnionId?: string;
    now?: number;
  }): number {
    const appId = safeToken(input.appId);
    const chatId = safeToken(input.chatId);
    const topicKey = botRoundTopicKey(chatId, input.rootId);
    const humanUnionId = typeof input.humanUnionId === 'string' && input.humanUnionId.trim()
      ? input.humanUnionId.trim()
      : null;
    const humanUnionIdKey = humanUnionId ?? '';
    const now = input.now ?? Date.now();

    return this.withWriteTransaction(() => {
      const resetSeq = this.nextTxSeq();

      // Identify exact participating co-hosted peer bots in THIS (chatId, topicKey) ONLY!
      const peerAppIds = new Set<string>();
      const localPeers = this.stmt(`
        SELECT DISTINCT peer_app_id FROM bot_round_buckets
        WHERE app_id = ? AND chat_id = ? AND topic_key = ?
          AND peer_app_id IS NOT NULL AND peer_app_id != ?
      `).all(appId, chatId, topicKey, appId) as Array<{ peer_app_id?: unknown }>;
      for (const r of localPeers) {
        const id = typeof r.peer_app_id === 'string' ? safeToken(r.peer_app_id, '') : '';
        if (id && id !== appId) peerAppIds.add(id);
      }
      const reversePeers = this.stmt(`
        SELECT DISTINCT app_id FROM bot_round_buckets
        WHERE chat_id = ? AND topic_key = ? AND peer_app_id = ? AND app_id != ?
      `).all(chatId, topicKey, appId, appId) as Array<{ app_id?: unknown }>;
      for (const r of reversePeers) {
        const id = typeof r.app_id === 'string' ? safeToken(r.app_id, '') : '';
        if (id && id !== appId) peerAppIds.add(id);
      }

      for (const targetAppId of peerAppIds) {
        this.stmt(`
          INSERT INTO bot_round_pair_human_resets (
            source_app_id, target_app_id, chat_id, topic_key, human_union_id_key, human_union_id, reset_at, reset_seq
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (source_app_id, target_app_id, chat_id, topic_key, human_union_id_key) DO UPDATE SET
            reset_at = CASE WHEN excluded.reset_seq >= bot_round_pair_human_resets.reset_seq THEN excluded.reset_at ELSE bot_round_pair_human_resets.reset_at END,
            reset_seq = CASE WHEN excluded.reset_seq >= bot_round_pair_human_resets.reset_seq THEN excluded.reset_seq ELSE bot_round_pair_human_resets.reset_seq END,
            human_union_id = CASE WHEN excluded.reset_seq >= bot_round_pair_human_resets.reset_seq THEN excluded.human_union_id ELSE bot_round_pair_human_resets.human_union_id END
        `).run(appId, targetAppId, chatId, topicKey, humanUnionIdKey, humanUnionId, now, resetSeq);
      }

      this.stmt(`
        DELETE FROM bot_round_held_messages
        WHERE app_id = ? AND chat_id = ? AND topic_key = ?
      `).run(appId, chatId, topicKey);

      this.stmt(`
        DELETE FROM bot_round_reject_notices
        WHERE app_id = ? AND chat_id = ? AND topic_key = ?
      `).run(appId, chatId, topicKey);

      this.stmt(`
        UPDATE bot_round_admitted_turns
        SET state = 'released', settled_at = ?
        WHERE app_id = ? AND chat_id = ? AND topic_key = ? AND state = 'in_flight'
      `).run(now, appId, chatId, topicKey);

      const rows = this.stmt(`
        SELECT peer_key FROM bot_round_buckets
        WHERE app_id = ? AND chat_id = ? AND topic_key = ?
      `).all(appId, chatId, topicKey) as Array<{ peer_key?: unknown }>;

      if (rows.length === 0) return 0;

      this.stmt(`
        UPDATE bot_round_buckets
        SET
          completed_rounds = 0,
          budget_rounds = NULL,
          budget_policy_max_rounds = NULL,
          exempt_until_human = 0,
          stopped_until_human = 0,
          pause_notice_sent = 0,
          pause_notice_state = 'none',
          pause_notice_owner = NULL,
          pause_notice_token = NULL,
          pause_notice_claimed_at = NULL,
          pause_notice_target_msg_id = NULL,
          pause_notice_reply_in_thread = 1,
          pause_notice_peer_name = NULL,
          pause_notice_limit = NULL,
          pending_nonce = NULL,
          pending_card_message_id = NULL,
          pending_created_at = NULL,
          pending_max_rounds = NULL,
          pending_peer_name = NULL,
          pending_coalesced = 0,
          pending_card_state = 'none',
          pending_card_owner = NULL,
          pending_card_claimed_at = NULL,
          pending_card_target_msg_id = NULL,
          pending_card_reply_in_thread = 1,
          human_reset_at = ?,
          human_reset_seq = ?,
          updated_at = ?
        WHERE app_id = ? AND chat_id = ? AND topic_key = ?
      `).run(now, resetSeq, now, appId, chatId, topicKey);
      return rows.length;
    });
  }

  /**
   * Reconcile scoped co-hosted pair human resets recorded by sibling bots while
   * `appId` was offline. Strictly scopes invalidation to exact matching
   * `(source_app_id = peer_app_id, target_app_id = appId, chat_id, topic_key)`
   * buckets where the intervening human passes `isPairResetAuthorized`, leaving
   * post-reset messages, unrelated pairs, unrelated bots, and other topics intact.
   */
  reconcileAuthorizedPairResets(input: {
    appId: string;
    isPairResetAuthorized: (reset: PairHumanResetRecord) => boolean;
    now?: number;
  }): number {
    const targetAppId = safeToken(input.appId);
    const now = input.now ?? Date.now();
    return this.withWriteTransaction(() => {
      const rows = this.stmt(`
        SELECT source_app_id, target_app_id, chat_id, topic_key, human_union_id, reset_at, reset_seq
        FROM bot_round_pair_human_resets
        WHERE target_app_id = ?
        ORDER BY reset_seq DESC
      `).all(targetAppId) as Array<Record<string, unknown>>;
      if (rows.length === 0) return 0;

      const bestByPair = new Map<string, PairHumanResetRecord>();
      for (const r of rows) {
        const rec: PairHumanResetRecord = {
          sourceAppId: String(r.source_app_id),
          targetAppId: String(r.target_app_id),
          chatId: String(r.chat_id),
          topicKey: String(r.topic_key),
          humanUnionId: typeof r.human_union_id === 'string' && r.human_union_id ? r.human_union_id : null,
          resetAt: Number(r.reset_at) || 0,
          resetSeq: Number(r.reset_seq) || 0,
        };
        const key = `${rec.sourceAppId}\0${rec.chatId}\0${rec.topicKey}`;
        if (bestByPair.has(key)) continue; // Ordered DESC by reset_seq
        if (!input.isPairResetAuthorized(rec)) continue;
        bestByPair.set(key, rec);
      }

      let reconciled = 0;
      for (const rec of bestByPair.values()) {
        const bucketRows = this.stmt(`
          SELECT * FROM bot_round_buckets
          WHERE app_id = ? AND chat_id = ? AND topic_key = ? AND peer_app_id = ?
        `).all(targetAppId, rec.chatId, rec.topicKey, rec.sourceAppId) as BucketRow[];
        for (const raw of bucketRows) {
          const bucket = rowToBucket(raw);
          if (bucket.humanResetSeq >= rec.resetSeq) continue;
          this.applyPairResetToBucket(targetAppId, bucket, rec.resetSeq, rec.resetAt, now);
          reconciled += 1;
        }
      }
      return reconciled;
    });
  }

  /**
   * Check whether a previously held message `(appId, messageId)` has been
   * invalidated by an authorized human reset (local OR scoped co-hosted pair
   * reset). Used both to short-circuit pre-admission side effects and to verify
   * replays across standalone and durable-primary paths.
   */
  isHeldMessageInvalidatedByHumanReset(input: {
    appId: string;
    messageId: string;
    chatId?: string;
    rootId?: string;
    peerAppId?: string;
    isPairResetAuthorized?: (reset: PairHumanResetRecord) => boolean;
    now?: number;
  }): boolean {
    const a = safeToken(input.appId);
    const m = safeToken(input.messageId, '');
    if (!m || m === '-') return false;
    const wm = this.readReplayWatermark(a, m);
    if (!wm) return false;
    const expectedChat = input.chatId ? safeToken(input.chatId, '') : '';
    if (expectedChat && wm.chatId !== expectedChat) return false;
    if (input.chatId && input.rootId !== undefined) {
      const expectedTopic = botRoundTopicKey(expectedChat, input.rootId);
      if (wm.topicKey !== expectedTopic) return false;
    }
    const now = input.now ?? Date.now();
    const bucket = this.readBucket(a, wm.chatId, wm.topicKey, wm.peerKey);
    if (bucket && isBeforeHumanReset(wm.heldSeq, wm.heldAt, bucket)) {
      return true;
    }
    const peerAppCandidates = new Set<string>();
    const explicitPeerApp = input.peerAppId ? safeToken(input.peerAppId, '') : '';
    if (explicitPeerApp && explicitPeerApp !== a) peerAppCandidates.add(explicitPeerApp);
    if (wm.peerKey.startsWith('cli_') && wm.peerKey !== a) peerAppCandidates.add(wm.peerKey);
    if (bucket?.peerAppId && bucket.peerAppId !== a) peerAppCandidates.add(bucket.peerAppId);
    for (const candidatePeerApp of peerAppCandidates) {
      const pairReset = this.findAuthorizedPairResetAfter(
        candidatePeerApp,
        a,
        wm.chatId,
        wm.topicKey,
        wm.heldSeq,
        wm.heldAt,
        input.isPairResetAuthorized,
      );
      if (pairReset) {
        if (bucket) {
          this.withWriteTransaction(() => {
            const freshBucket = this.readBucket(a, wm.chatId, wm.topicKey, wm.peerKey);
            if (freshBucket) {
              this.applyPairResetToBucket(a, freshBucket, pairReset.resetSeq, pairReset.resetAt, now);
            }
          });
        }
        return true;
      }
    }
    return false;
  }

  /**
   * Final pre-dispatch race fence: confirms an admitted turn (or replayed held
   * message) has NOT been released or invalidated by an intervening local or
   * paired authorized human reset between `evaluateInboundBotTrigger` and
   * entering the actual dispatch lane. Returns `true` when safe to dispatch,
   * `false` (after releasing any in-flight slot) when invalidated.
   */
  recheckAdmittedTurnBeforeDispatch(input: {
    appId: string;
    triggerMessageId: string;
    isPairResetAuthorized?: (reset: PairHumanResetRecord) => boolean;
    now?: number;
  }): boolean {
    const a = safeToken(input.appId);
    const m = safeToken(input.triggerMessageId, '');
    if (!m || m === '-') return true;
    const now = input.now ?? Date.now();
    const wm = this.readReplayWatermark(a, m);
    // Only fence previously held/deferred replays (messages with a durable
    // replay watermark) so ordinary live non-held bot turns keep existing
    // in-flight semantics unchanged.
    if (!wm) return true;
    const admitted = this.stmt(`
      SELECT chat_id, topic_key, peer_key, admitted_at, admitted_seq, state
      FROM bot_round_admitted_turns
      WHERE app_id = ? AND trigger_message_id = ?
    `).get(a, m) as {
      chat_id?: unknown;
      topic_key?: unknown;
      peer_key?: unknown;
      admitted_at?: unknown;
      admitted_seq?: unknown;
      state?: unknown;
    } | undefined;
    if (admitted && admitted.state === 'released') return false;

    const chatId = admitted ? String(admitted.chat_id ?? '') : wm.chatId;
    const topicKey = admitted ? String(admitted.topic_key ?? '') : wm.topicKey;
    const peerKey = admitted ? String(admitted.peer_key ?? '') : wm.peerKey;
    const bucket = this.readBucket(a, chatId, topicKey, peerKey);

    const localStale = Boolean(
      bucket && (
        isBeforeHumanReset(wm.heldSeq, wm.heldAt, bucket)
        || (admitted && isBeforeHumanReset(Number(admitted.admitted_seq) || 0, Number(admitted.admitted_at) || 0, bucket))
      ),
    );
    if (localStale) {
      if (admitted && admitted.state === 'in_flight') {
        this.withWriteTransaction(() => {
          this.stmt(`
            UPDATE bot_round_admitted_turns
            SET state = 'released', settled_at = ?
            WHERE app_id = ? AND trigger_message_id = ? AND state = 'in_flight'
          `).run(now, a, m);
        });
      }
      return false;
    }

    const peerApp = bucket?.peerAppId ?? (peerKey.startsWith('cli_') && peerKey !== a ? peerKey : null);
    const pairReset = this.findAuthorizedPairResetAfter(
      peerApp,
      a,
      chatId,
      topicKey,
      wm.heldSeq,
      wm.heldAt,
      input.isPairResetAuthorized,
    );
    if (pairReset) {
      this.withWriteTransaction(() => {
        const freshBucket = this.readBucket(a, chatId, topicKey, peerKey);
        if (freshBucket) {
          this.applyPairResetToBucket(a, freshBucket, pairReset.resetSeq, pairReset.resetAt, now);
        }
        this.stmt(`
          UPDATE bot_round_admitted_turns
          SET state = 'released', settled_at = ?
          WHERE app_id = ? AND trigger_message_id = ? AND state = 'in_flight'
        `).run(now, a, m);
      });
      return false;
    }
    return true;
  }

  /**
   * Durably claim the right to send a single standalone visible rejection notice
   * for `(appId, chatId, topicKey, peerKey, noticeKey)` so duplicate webhooks,
   * repeated burst overflows on the same full queue, or process restarts never
   * spam duplicate notices into the topic.
   */
  claimStandaloneRejectNotice(input: {
    appId: string;
    chatId: string;
    topicKey: string;
    peerKey: string;
    noticeKey: string;
    ownerId?: string;
    now?: number;
    isOwnerAlive?: (ownerId: string, pid: number | null) => boolean;
  }): { claimed: true; token: string } | { claimed: false } {
    const a = safeToken(input.appId);
    const c = safeToken(input.chatId);
    const p = safeToken(input.peerKey);
    const key = input.noticeKey.trim().slice(0, 240);
    if (!key) return { claimed: false };
    const ownerId = input.ownerId ?? DEFAULT_PROCESS_OWNER_ID;
    const now = input.now ?? Date.now();
    return this.withWriteTransaction(() => {
      this.registerOwner(ownerId, now);
      const existing = this.stmt(`
        SELECT state, owner_id, claimed_at
        FROM bot_round_reject_notices
        WHERE app_id = ? AND chat_id = ? AND topic_key = ? AND peer_key = ? AND notice_key = ?
      `).get(a, c, input.topicKey, p, key) as { state?: unknown; owner_id?: unknown; claimed_at?: unknown } | undefined;
      if (existing) {
        if (existing.state === 'sent') {
          return { claimed: false };
        }
        const existingOwner = typeof existing.owner_id === 'string' && existing.owner_id ? existing.owner_id : null;
        const claimedAt = Number(existing.claimed_at) || 0;
        const ownedLive = existing.state === 'sending' && (
          (existingOwner === ownerId && now - claimedAt < BOT_ROUND_NOTIFY_LEASE_MS)
          || (existingOwner !== ownerId && !this.isOwnerProvablyDead(existingOwner, input))
        );
        if (ownedLive) {
          return { claimed: false };
        }
      }
      const token = randomUUID();
      this.stmt(`
        INSERT INTO bot_round_reject_notices (
          app_id, chat_id, topic_key, peer_key, notice_key, state, owner_id, token, claimed_at, sent_at
        ) VALUES (?, ?, ?, ?, ?, 'sending', ?, ?, ?, NULL)
        ON CONFLICT (app_id, chat_id, topic_key, peer_key, notice_key) DO UPDATE SET
          state = 'sending',
          owner_id = excluded.owner_id,
          token = excluded.token,
          claimed_at = excluded.claimed_at,
          sent_at = NULL
      `).run(a, c, input.topicKey, p, key, ownerId, token, now);
      return { claimed: true, token };
    });
  }

  /** Confirm that a standalone visible rejection notice was delivered with a Feishu receipt. */
  markStandaloneRejectNoticeSent(input: {
    appId: string;
    chatId: string;
    topicKey: string;
    peerKey: string;
    noticeKey: string;
    token: string;
    now?: number;
  }): boolean {
    const a = safeToken(input.appId);
    const c = safeToken(input.chatId);
    const p = safeToken(input.peerKey);
    const key = input.noticeKey.trim().slice(0, 240);
    const now = input.now ?? Date.now();
    return this.withWriteTransaction(() => {
      const res = this.stmt(`
        UPDATE bot_round_reject_notices
        SET state = 'sent', sent_at = ?
        WHERE app_id = ? AND chat_id = ? AND topic_key = ? AND peer_key = ? AND notice_key = ?
          AND state = 'sending' AND token = ?
      `).run(now, a, c, input.topicKey, p, key, input.token);
      return Number((res as { changes?: unknown })?.changes ?? 0) > 0;
    });
  }

  /** Release a standalone rejection notice claim after a transient send error so retries can deliver it. */
  releaseStandaloneRejectNoticeClaim(input: {
    appId: string;
    chatId: string;
    topicKey: string;
    peerKey: string;
    noticeKey: string;
    token: string;
  }): boolean {
    const a = safeToken(input.appId);
    const c = safeToken(input.chatId);
    const p = safeToken(input.peerKey);
    const key = input.noticeKey.trim().slice(0, 240);
    return this.withWriteTransaction(() => {
      const res = this.stmt(`
        DELETE FROM bot_round_reject_notices
        WHERE app_id = ? AND chat_id = ? AND topic_key = ? AND peer_key = ? AND notice_key = ?
          AND state = 'sending' AND token = ?
      `).run(a, c, input.topicKey, p, key, input.token);
      return Number((res as { changes?: unknown })?.changes ?? 0) > 0;
    });
  }

  /** Read-only count of preserved unapproved confirm-overflow rows for a bucket (tests/diagnostics). */
  countConfirmOverflowMessages(appId: string, chatId: string, rootId: string | undefined, peerKey: string): number {
    const a = safeToken(appId);
    const c = safeToken(chatId);
    const topicKey = botRoundTopicKey(c, rootId);
    const p = safeToken(peerKey);
    const queryCount = (key: string): number => {
      const row = this.stmt(`
        SELECT COUNT(*) AS cnt FROM bot_round_held_messages
        WHERE app_id = ? AND nonce = ? AND approved = 0 AND wait_kind = 'confirm_overflow'
      `).get(a, confirmOverflowNonce(topicKey, key)) as { cnt?: unknown } | undefined;
      return Number(row?.cnt ?? 0);
    };
    const direct = queryCount(p);
    if (direct > 0) return direct;
    const alias = p.startsWith('ou_') ? this.lookupTrustedPeerAppId(a, p) : undefined;
    return alias ? queryCount(alias) : 0;
  }

  /** Read-only snapshot for tests and diagnostics. */
  inspectBucket(appId: string, chatId: string, rootId: string | undefined, peerKey: string): BotRoundBucketSnapshot | undefined {
    const a = safeToken(appId);
    const c = safeToken(chatId);
    const topicKey = botRoundTopicKey(c, rootId);
    const p = safeToken(peerKey);
    const direct = this.readBucket(a, c, topicKey, p);
    if (direct) return direct;
    const alias = p.startsWith('ou_') ? this.lookupTrustedPeerAppId(a, p) : undefined;
    return alias ? this.readBucket(a, c, topicKey, alias) : undefined;
  }

  /** Read-only held count for a nonce (tests/diagnostics). */
  countHeldMessages(appId: string, nonce: string): number {
    const row = this.stmt(
      'SELECT COUNT(*) AS cnt FROM bot_round_held_messages WHERE app_id = ? AND nonce = ?',
    ).get(safeToken(appId), nonce) as { cnt?: unknown } | undefined;
    return Number(row?.cnt ?? 0);
  }

  /** Read-only count of active `in_flight` turns on a bucket (tests/diagnostics). */
  countInFlightTurns(appId: string, chatId: string, rootId: string | undefined, peerKey: string): number {
    const a = safeToken(appId);
    const c = safeToken(chatId);
    const topicKey = botRoundTopicKey(c, rootId);
    const p = safeToken(peerKey);
    const queryCount = (key: string): number => {
      const row = this.stmt(`
        SELECT COUNT(*) AS cnt FROM bot_round_admitted_turns
        WHERE app_id = ? AND chat_id = ? AND topic_key = ? AND peer_key = ? AND state = 'in_flight'
      `).get(a, c, topicKey, key) as { cnt?: unknown } | undefined;
      return Number(row?.cnt ?? 0);
    };
    const direct = queryCount(p);
    if (direct > 0) return direct;
    const alias = p.startsWith('ou_') ? this.lookupTrustedPeerAppId(a, p) : undefined;
    return alias ? queryCount(alias) : 0;
  }
}

const storesByDir = new Map<string, BotRoundGuardStore>();

export function getBotRoundGuardStore(dataDir: string): BotRoundGuardStore {
  let store = storesByDir.get(dataDir);
  if (!store) {
    store = BotRoundGuardStore.open(dataDir);
    storesByDir.set(dataDir, store);
  }
  return store;
}

export function invalidateBotRoundGuardStore(dataDir: string): void {
  const existing = storesByDir.get(dataDir);
  if (existing) {
    storesByDir.delete(dataDir);
    try { existing.close(); } catch { /* ignore */ }
  }
}

/**
 * Record an effective final reply only when a round-guard database actually
 * exists in `dataDir`. An admitted bot trigger always creates the database on
 * disk before its turn runs (same-process or co-hosted sibling), so a missing
 * database means no turn can be tracked and avoids creating empty SQLite files
 * on human-only bots or ephemeral test directories.
 */
export function recordBotRoundEffectiveReplyIfTracked(
  dataDir: string,
  input: {
    appId: string;
    triggerMessageId: string;
    replyMessageId: string;
    now?: number;
  },
): RecordEffectiveReplyResult {
  if (!existsSync(join(dataDir, BOT_ROUND_GUARD_DB_FILENAME))) {
    return { recorded: false, reason: 'not_tracked' };
  }
  return getBotRoundGuardStore(dataDir).recordEffectiveReply(input);
}

/**
 * Release an admitted in-flight bot turn that ended without an effective final
 * reply (only when `bot-round-guard.sqlite` exists in `dataDir`).
 */
export function releaseBotRoundAdmittedTurnIfTracked(
  dataDir: string,
  input: {
    appId: string;
    triggerMessageId: string;
    chatId?: string;
    topicKey?: string;
    now?: number;
  },
): ReleaseAdmittedTurnResult {
  if (!existsSync(join(dataDir, BOT_ROUND_GUARD_DB_FILENAME))) {
    return { released: false, hasDeferredInFlight: false };
  }
  return getBotRoundGuardStore(dataDir).releaseAdmittedTurn(input);
}

/**
 * Reset a topic's bot-round counters on a trusted human message ONLY when
 * `bot-round-guard.sqlite` already exists in `dataDir`. If the database file
 * does not exist, neither this bot nor any co-hosted peer in `dataDir` has any
 * round-guard buckets or held messages, so we avoid creating an empty SQLite
 * file on unconfigured human-only bots.
 */
export function resetBotRoundTopicOnHumanMessageIfTracked(
  dataDir: string,
  input: {
    appId: string;
    chatId: string;
    rootId: string | undefined;
    humanUnionId?: string;
    now?: number;
  },
): number {
  if (!existsSync(join(dataDir, BOT_ROUND_GUARD_DB_FILENAME))) {
    return 0;
  }
  return getBotRoundGuardStore(dataDir).resetTopicOnHumanMessage(input);
}

/**
 * Fast-path check whether a message was previously held in `bot-round-guard.sqlite`
 * and subsequently invalidated by an authorized human reset (returns `false`
 * without creating SQLite when the database does not exist).
 */
export function isBotRoundHeldMessageStaleIfTracked(
  dataDir: string,
  input: {
    appId: string;
    messageId: string;
    chatId?: string;
    rootId?: string;
    peerAppId?: string;
    isPairResetAuthorized?: (reset: PairHumanResetRecord) => boolean;
    now?: number;
  },
): boolean {
  if (!existsSync(join(dataDir, BOT_ROUND_GUARD_DB_FILENAME))) {
    return false;
  }
  return getBotRoundGuardStore(dataDir).isHeldMessageInvalidatedByHumanReset(input);
}

/**
 * Fast-path pre-dispatch race check (returns `true` without creating SQLite when
 * the database does not exist).
 */
export function recheckBotRoundAdmittedTurnBeforeDispatchIfTracked(
  dataDir: string,
  input: {
    appId: string;
    triggerMessageId: string;
    isPairResetAuthorized?: (reset: PairHumanResetRecord) => boolean;
    now?: number;
  },
): boolean {
  if (!existsSync(join(dataDir, BOT_ROUND_GUARD_DB_FILENAME))) {
    return true;
  }
  return getBotRoundGuardStore(dataDir).recheckAdmittedTurnBeforeDispatch(input);
}

export interface BotRoundSessionProbeTarget {
  larkAppId: string;
  worker: unknown | null;
  currentTurnId?: string;
  pendingTurnId?: string;
  replyCardRunningTurnId?: string;
  managedTurnOrigin?: { turnId?: string; identityTurnId?: string };
  remoteFollowUpQueued?: { turnId?: string };
  busySinceAt?: number;
  pendingWaitPromises?: Map<string, unknown>;
  session: {
    status?: string;
    turnReplyContexts?: Record<string, { sourceMessageId?: string }>;
    lastFailedTurn?: { turnId?: string };
    lastTurn?: { turnId?: string; outcome?: string };
  };
}

/**
 * Collect ALL deduplicated active runtime turn IDs owned by a session — single
 * source of truth shared by BOTH `probeBotRoundTurnLiveness` AND confirmed
 * `closeSessionBody` cleanup so runtime fields can never drift out of sync.
 *
 * Lives in this leaf service module (re-exported by `bot-round-recovery.ts`) so
 * lightweight test harnesses like `worker-pool-function-harness.ts` can bind
 * the real function without transitively importing `event-dispatcher.ts`.
 */
export function collectBotRoundActiveTurnIds(ds: BotRoundSessionProbeTarget): string[] {
  const activeIds = new Set<string>();
  if (ds.currentTurnId) activeIds.add(ds.currentTurnId);
  if (ds.pendingTurnId) activeIds.add(ds.pendingTurnId);
  if (ds.replyCardRunningTurnId) activeIds.add(ds.replyCardRunningTurnId);
  if (ds.managedTurnOrigin?.turnId) activeIds.add(ds.managedTurnOrigin.turnId);
  if (ds.managedTurnOrigin?.identityTurnId) activeIds.add(ds.managedTurnOrigin.identityTurnId);
  if (ds.remoteFollowUpQueued?.turnId) activeIds.add(ds.remoteFollowUpQueued.turnId);
  if (ds.pendingWaitPromises) {
    for (const k of ds.pendingWaitPromises.keys()) {
      if (k) activeIds.add(k);
    }
  }
  return [...activeIds];
}

const storeResetHooks = new Set<() => void>();

/** Register a lightweight cleanup hook invoked by `__resetBotRoundGuardStoresForTest()`. */
export function registerBotRoundStoreResetHook(hook: () => void): void {
  storeResetHooks.add(hook);
}

export function __resetBotRoundGuardStoresForTest(): void {
  for (const hook of storeResetHooks) {
    try { hook(); } catch { /* ignore */ }
  }
  for (const store of storesByDir.values()) {
    try { store.close(); } catch { /* ignore */ }
  }
  storesByDir.clear();
  activeDeliveryTokensByKey.clear();
}
