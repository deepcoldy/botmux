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
import { openDatabaseSyncOrThrow, type DatabaseSyncLike, type StatementLike } from './sqlite-compat.js';

export const BOT_ROUND_GUARD_DB_FILENAME = 'bot-round-guard.sqlite';
export const BOT_ROUND_PENDING_TTL_MS = 24 * 60 * 60 * 1000; // 24h
export const BOT_ROUND_MAX_HELD_MESSAGES = 5;
export const BOT_ROUND_MAX_HELD_PAYLOAD_BYTES = 64 * 1024;
export const BOT_ROUND_HISTORY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // 7d
/** Short window to coalesce simultaneous opposite-direction cards on the same host. */
export const BOT_ROUND_DUAL_CARD_COALESCE_MS = 10_000;
/** Upper bound for an unsettled admitted turn before its in-flight budget slot auto-releases. */
export const BOT_ROUND_IN_FLIGHT_TTL_MS = 10 * 60 * 1000; // 10m
/** Lease window for an in-process outbound confirm card or pause notice send. */
export const BOT_ROUND_NOTIFY_LEASE_MS = 30_000; // 30s
/** Lease window for an in-process approved held message delivery attempt. */
export const BOT_ROUND_CLAIM_LEASE_MS = 30_000; // 30s

const DEFAULT_PROCESS_OWNER_ID = `proc:${process.pid}:${randomUUID()}`;
const SAFE_TOKEN = /^[A-Za-z0-9_.:-]{1,160}$/;

function safeToken(raw: string | undefined | null, fallback = '-'): string {
  const trimmed = (raw ?? '').trim();
  return trimmed && SAFE_TOKEN.test(trimmed) ? trimmed : fallback;
}

function deferredInFlightNonce(topicKey: string, peerKey: string): string {
  return `deferred:${topicKey}:${peerKey}`;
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

export interface BotRoundBucketSnapshot {
  appId: string;
  chatId: string;
  topicKey: string;
  peerKey: string;
  /** Resolved co-hosted sibling Lark app_id for `peerKey`, when known (null for external/unresolved bots). */
  peerAppId: string | null;
  completedRounds: number;
  budgetRounds: number | null;
  exemptUntilHuman: boolean;
  stoppedUntilHuman: boolean;
  pauseNoticeSent: boolean;
  pauseNoticeState: PauseNoticeDeliveryState;
  pauseNoticeOwner: string | null;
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
      completedRounds: number;
      inFlightRounds: number;
      budgetRounds: number;
      heldCount: number;
      overflow: boolean;
      duplicate: boolean;
    }
  | {
      decision: 'confirm_new';
      topicKey: string;
      nonce: string;
      targetMessageId: string;
      replyInThread: boolean;
      peerName?: string;
      completedRounds: number;
      budgetRounds: number;
      continueStep: number;
      heldCount: number;
      /** True when another local bot has an active confirmed-sent card on the same topic within the coalesce window. */
      coalescedWithLocalPeerCard: boolean;
    }
  | {
      decision: 'confirm_held';
      topicKey: string;
      nonce: string;
      completedRounds: number;
      budgetRounds: number;
      heldCount: number;
      overflow: boolean;
      duplicate: boolean;
    }
  | {
      decision: 'pause';
      topicKey: string;
      completedRounds: number;
      budgetRounds: number;
      sendPauseNotice: boolean;
      pauseSeq: number;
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

export interface LeaseApprovedHeldOptions {
  now?: number;
  ownerId?: string;
  leaseMs?: number;
  /**
   * Optional live policy/auth re-validator called inside the atomic SQLite lease
   * transaction for each non-expired, non-stopped, non-reset `approved = 1` row.
   */
  evaluateRow?: (meta: ApprovedHeldMessageMeta) => ApprovedHeldMessageDecision;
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
      /** Co-hosted peer buckets that have approved held messages ready to be leased and replayed by their owning daemon. */
      peerReplayTargets?: Array<{ appId: string; nonce: string }>;
    }
  | {
      ok: false;
      reason: 'not_found' | 'nonce_mismatch' | 'card_mismatch' | 'expired' | 'policy_changed';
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
    };

interface BucketRow {
  app_id: unknown;
  chat_id: unknown;
  topic_key: unknown;
  peer_key: unknown;
  peer_app_id?: unknown;
  completed_rounds: unknown;
  budget_rounds: unknown;
  exempt_until_human: unknown;
  stopped_until_human: unknown;
  pause_notice_sent: unknown;
  pause_notice_state?: unknown;
  pause_notice_owner?: unknown;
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
    exemptUntilHuman: Number(row.exempt_until_human) === 1,
    stoppedUntilHuman: Number(row.stopped_until_human) === 1,
    pauseNoticeSent: pauseNoticeState === 'sent' || Number(row.pause_notice_sent) === 1,
    pauseNoticeState,
    pauseNoticeOwner: row.pause_notice_owner == null ? null : String(row.pause_notice_owner),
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
  private lastPruneAt = 0;

  private constructor(private readonly db: DatabaseSyncLike) {}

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

        CREATE TABLE IF NOT EXISTS bot_round_buckets (
          app_id TEXT NOT NULL,
          chat_id TEXT NOT NULL,
          topic_key TEXT NOT NULL,
          peer_key TEXT NOT NULL,
          peer_app_id TEXT,
          completed_rounds INTEGER NOT NULL DEFAULT 0,
          budget_rounds INTEGER,
          exempt_until_human INTEGER NOT NULL DEFAULT 0,
          stopped_until_human INTEGER NOT NULL DEFAULT 0,
          pause_notice_sent INTEGER NOT NULL DEFAULT 0,
          pause_notice_state TEXT NOT NULL DEFAULT 'none',
          pause_notice_owner TEXT,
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
          peer_prior_exempt INTEGER,
          is_local_approval INTEGER NOT NULL DEFAULT 0,
          claim_token TEXT,
          claimed_at INTEGER,
          claim_owner TEXT,
          PRIMARY KEY (app_id, nonce, message_id)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS idx_bot_round_held_topic
          ON bot_round_held_messages (app_id, chat_id, topic_key);
      `);
      // Idempotent additive migrations for pre-existing local SQLite stores.
      const migrations = [
        'ALTER TABLE bot_round_buckets ADD COLUMN pending_coalesced INTEGER NOT NULL DEFAULT 0;',
        'ALTER TABLE bot_round_buckets ADD COLUMN peer_app_id TEXT;',
        'ALTER TABLE bot_round_buckets ADD COLUMN human_reset_seq INTEGER NOT NULL DEFAULT 0;',
        "ALTER TABLE bot_round_buckets ADD COLUMN pending_card_state TEXT NOT NULL DEFAULT 'none';",
        'ALTER TABLE bot_round_buckets ADD COLUMN pending_card_owner TEXT;',
        'ALTER TABLE bot_round_buckets ADD COLUMN pending_card_claimed_at INTEGER;',
        'ALTER TABLE bot_round_buckets ADD COLUMN pending_card_target_msg_id TEXT;',
        'ALTER TABLE bot_round_buckets ADD COLUMN pending_card_reply_in_thread INTEGER NOT NULL DEFAULT 1;',
        "ALTER TABLE bot_round_buckets ADD COLUMN pause_notice_state TEXT NOT NULL DEFAULT 'none';",
        'ALTER TABLE bot_round_buckets ADD COLUMN pause_notice_owner TEXT;',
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
        'ALTER TABLE bot_round_held_messages ADD COLUMN approved INTEGER NOT NULL DEFAULT 0;',
        'ALTER TABLE bot_round_held_messages ADD COLUMN approved_at INTEGER;',
        'ALTER TABLE bot_round_held_messages ADD COLUMN approved_by_union_id TEXT;',
        'ALTER TABLE bot_round_held_messages ADD COLUMN approved_action TEXT;',
        'ALTER TABLE bot_round_held_messages ADD COLUMN peer_prior_budget INTEGER;',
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

        CREATE INDEX IF NOT EXISTS idx_bot_round_buckets_pair_pending
          ON bot_round_buckets (app_id, chat_id, topic_key, peer_app_id, pending_created_at);
        CREATE INDEX IF NOT EXISTS idx_bot_round_admitted_bucket_state
          ON bot_round_admitted_turns (app_id, chat_id, topic_key, peer_key, state);
      `);
      db.exec('COMMIT;');
      return new BotRoundGuardStore(db);
    } catch (error) {
      try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
      try { db.close(); } catch { /* ignore */ }
      throw error;
    }
  }

  close(): void {
    this.statements.clear();
    this.db.close();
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
    this.stmt('DELETE FROM bot_round_admitted_turns WHERE admitted_at < ?').run(cutoff);
    this.stmt('DELETE FROM bot_round_completed_turns WHERE completed_at < ?').run(cutoff);
    const expiredHeldCutoff = now - BOT_ROUND_PENDING_TTL_MS;
    this.stmt('DELETE FROM bot_round_held_messages WHERE held_at < ?').run(expiredHeldCutoff);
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
        completed_rounds, budget_rounds,
        exempt_until_human, stopped_until_human,
        pause_notice_sent, pause_notice_state, pause_notice_owner, pause_notice_claimed_at,
        pause_notice_target_msg_id, pause_notice_reply_in_thread, pause_notice_peer_name,
        pause_notice_limit, pause_seq,
        pending_nonce, pending_card_message_id, pending_created_at,
        pending_max_rounds, pending_peer_name, pending_coalesced,
        pending_card_state, pending_card_owner, pending_card_claimed_at,
        pending_card_target_msg_id, pending_card_reply_in_thread,
        human_reset_at, human_reset_seq, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?,
        ?, ?,
        ?, ?,
        ?, ?, ?, ?,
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
        exempt_until_human = excluded.exempt_until_human,
        stopped_until_human = excluded.stopped_until_human,
        pause_notice_sent = excluded.pause_notice_sent,
        pause_notice_state = excluded.pause_notice_state,
        pause_notice_owner = excluded.pause_notice_owner,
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
      bucket.exemptUntilHuman ? 1 : 0,
      bucket.stoppedUntilHuman ? 1 : 0,
      bucket.pauseNoticeSent ? 1 : 0,
      bucket.pauseNoticeState,
      bucket.pauseNoticeOwner,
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
      exemptUntilHuman: false,
      stoppedUntilHuman: false,
      pauseNoticeSent: false,
      pauseNoticeState: 'none',
      pauseNoticeOwner: null,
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
  ): number {
    const rows = this.stmt(`
      SELECT trigger_message_id, admitted_at, admitted_seq
      FROM bot_round_admitted_turns
      WHERE app_id = ? AND chat_id = ? AND topic_key = ? AND peer_key = ? AND state = 'in_flight'
    `).all(appId, chatId, topicKey, peerKey) as Array<{
      trigger_message_id?: unknown;
      admitted_at?: unknown;
      admitted_seq?: unknown;
    }>;

    let active = 0;
    for (const row of rows) {
      const triggerId = String(row.trigger_message_id ?? '');
      const admittedAt = Number(row.admitted_at) || 0;
      const admittedSeq = Number(row.admitted_seq) || 0;
      const staleReset = isBeforeHumanReset(admittedSeq, admittedAt, bucket);
      const expiredLease = now - admittedAt >= BOT_ROUND_IN_FLIGHT_TTL_MS;
      if (staleReset || expiredLease) {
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

  private holdMessageForNonce(
    appId: string,
    nonce: string,
    chatId: string,
    topicKey: string,
    peerKey: string,
    messageId: string,
    payload: unknown,
    now: number,
    opts?: { waitKind?: 'confirm' | 'in_flight'; replyInThread?: boolean; peerName?: string },
  ): { heldCount: number; duplicate: boolean; overflow: boolean } {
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
    if (count >= BOT_ROUND_MAX_HELD_MESSAGES) {
      return { heldCount: count, duplicate: false, overflow: true };
    }
    const serialized = serializeHeldPayload(payload);
    if (serialized === null) {
      return { heldCount: count, duplicate: false, overflow: true };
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
    return { heldCount: count + 1, duplicate: false, overflow: false };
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
    const deferredNonce = deferredInFlightNonce(topicKey, peerKey);
    const rows = this.stmt(`
      SELECT message_id, payload_json, held_at, held_seq, reply_in_thread, peer_name
      FROM bot_round_held_messages
      WHERE app_id = ? AND nonce = ? AND approved = 0 AND wait_kind = 'in_flight'
      ORDER BY seq ASC
    `).all(appId, deferredNonce) as Array<Record<string, unknown>>;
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

    for (const row of rows) {
      const msgId = String(row.message_id ?? '');
      const heldAt = Number(row.held_at) || 0;
      const heldSeq = Number(row.held_seq) || 0;
      const expired = now - heldAt >= BOT_ROUND_PENDING_TTL_MS || isBeforeHumanReset(heldSeq, heldAt, bucket);
      const dup = Boolean(this.stmt(
        'SELECT 1 FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? AND message_id = ?',
      ).get(appId, targetNonce, msgId));
      if (!expired && !dup && count < BOT_ROUND_MAX_HELD_MESSAGES && typeof row.payload_json === 'string') {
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
      }
      this.stmt('DELETE FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? AND message_id = ?')
        .run(appId, deferredNonce, msgId);
    }
    return { moved, firstMessageId, firstReplyInThread, firstPeerName };
  }

  private hasDeferredInFlightRows(appId: string, topicKey: string, peerKey: string): boolean {
    const row = this.stmt(`
      SELECT 1 FROM bot_round_held_messages
      WHERE app_id = ? AND nonce = ? AND approved = 0 AND wait_kind = 'in_flight'
      LIMIT 1
    `).get(appId, deferredInFlightNonce(topicKey, peerKey));
    return Boolean(row);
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
    /** Optional resolved local sibling Lark app_id for `peerKey` (scopes co-hosted coalescing & sync to this exact pair). */
    peerAppId?: string;
    peerName?: string;
    messageId: string;
    policy: ResolvedBotRoundPolicy;
    payload?: unknown;
    replyInThread?: boolean;
    ownerId?: string;
    now?: number;
  }): EvaluateInboundBotTriggerResult {
    const appId = safeToken(input.appId);
    const chatId = safeToken(input.chatId);
    const topicKey = botRoundTopicKey(chatId, input.rootId);
    const peerKey = safeToken(input.peerKey);
    const messageId = safeToken(input.messageId);
    const ownerId = input.ownerId ?? DEFAULT_PROCESS_OWNER_ID;
    const replyInThread = input.replyInThread !== false;
    const now = input.now ?? Date.now();

    if (input.policy.mode === 'unlimited') {
      return {
        decision: 'allow',
        reason: 'unlimited',
        topicKey,
        completedRounds: 0,
        budgetRounds: null,
      };
    }

    return this.withWriteTransaction(() => {
      this.maybePruneHistory(now);

      const bucket = this.readBucket(appId, chatId, topicKey, peerKey)
        ?? this.emptyBucket(appId, chatId, topicKey, peerKey, now);
      const explicitPeerAppId = input.peerAppId ? safeToken(input.peerAppId, '') : '';
      const inferredPeerAppId = !explicitPeerAppId && peerKey.startsWith('cli_') ? peerKey : '';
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
          budgetRounds: bucket.budgetRounds ?? input.policy.maxRounds,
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
        // If pause notice has not been confirmed sent AND is not currently being
        // sent by THIS live process within its lease window (e.g. crashed before
        // send or rolled back), re-claim sending ownership so the notice is never
        // permanently lost.
        const activelySendingPause = bucket.pauseNoticeState === 'sending'
          && bucket.pauseNoticeOwner === ownerId
          && bucket.pauseNoticeClaimedAt !== null
          && now - bucket.pauseNoticeClaimedAt < BOT_ROUND_NOTIFY_LEASE_MS;
        if (input.policy.mode === 'pause' && bucket.pauseNoticeState !== 'sent' && !activelySendingPause) {
          const effectiveBudget = bucket.budgetRounds ?? input.policy.maxRounds;
          if (bucket.pauseSeq <= 0) bucket.pauseSeq = this.nextTxSeq();
          bucket.pauseNoticeSent = false;
          bucket.pauseNoticeState = 'sending';
          bucket.pauseNoticeOwner = ownerId;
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
            completedRounds: bucket.completedRounds,
            budgetRounds: effectiveBudget,
            sendPauseNotice: true,
            pauseSeq: bucket.pauseSeq,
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
            admitted_at, admitted_seq, state, settled_at, owner_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'in_flight', NULL, ?)
          ON CONFLICT (app_id, trigger_message_id) DO UPDATE SET
            chat_id = excluded.chat_id,
            topic_key = excluded.topic_key,
            peer_key = excluded.peer_key,
            admitted_at = excluded.admitted_at,
            admitted_seq = excluded.admitted_seq,
            state = 'in_flight',
            settled_at = NULL,
            owner_id = excluded.owner_id
        `).run(appId, messageId, chatId, topicKey, peerKey, now, admittedSeq, ownerId);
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

      const effectiveBudget = bucket.budgetRounds ?? input.policy.maxRounds;
      const inFlight = this.countActiveInFlight(appId, chatId, topicKey, peerKey, bucket, now);

      if (bucket.completedRounds + inFlight < effectiveBudget) {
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
      if (bucket.completedRounds < effectiveBudget) {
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
        bucket.updatedAt = now;
        this.upsertBucket(bucket);
        return {
          decision: 'defer_in_flight',
          topicKey,
          completedRounds: bucket.completedRounds,
          inFlightRounds: inFlight,
          budgetRounds: effectiveBudget,
          heldCount: held.heldCount,
          overflow: held.overflow,
          duplicate: held.duplicate,
        };
      }

      // Reached budget (completedRounds >= effectiveBudget) -> before round N+1 starts!
      if (input.policy.mode === 'pause') {
        if (bucket.pendingNonce !== null) {
          this.clearPendingOnBucket(appId, bucket);
        }
        // Discard any deferred in-flight messages once paused.
        this.stmt('DELETE FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? AND approved = 0')
          .run(appId, deferredInFlightNonce(topicKey, peerKey));
        const sendPauseNotice = bucket.pauseNoticeState !== 'sent';
        const pauseSeq = bucket.pauseSeq > 0 ? bucket.pauseSeq : this.nextTxSeq();
        bucket.stoppedUntilHuman = true;
        bucket.pauseSeq = pauseSeq;
        if (sendPauseNotice) {
          bucket.pauseNoticeSent = false;
          bucket.pauseNoticeState = 'sending';
          bucket.pauseNoticeOwner = ownerId;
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
          completedRounds: bucket.completedRounds,
          budgetRounds: effectiveBudget,
          sendPauseNotice,
          pauseSeq,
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

        const continueStep = bucket.pendingMaxRounds ?? (input.policy.maxRounds || BOT_ROUND_DEFAULT_MAX_ROUNDS);
        const targetMessageId = bucket.pendingCardTargetMessageId ?? messageId;

        // 1) Coalesced bucket whose sibling card is no longer active -> promote and send our own card.
        if (bucket.pendingCardState === 'coalesced' && !peerHasSentCard) {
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
            nonce: bucket.pendingNonce,
            targetMessageId,
            replyInThread: bucket.pendingCardReplyInThread,
            peerName: bucket.pendingPeerName ?? undefined,
            completedRounds: bucket.completedRounds,
            budgetRounds: effectiveBudget,
            continueStep,
            heldCount: held.heldCount,
            coalescedWithLocalPeerCard: false,
          };
        }

        // 2) Failed (`pending`) or crash-orphaned (`sending` from dead process or expired lease) card send ->
        // either coalesce if peer now has a confirmed-sent card, or re-claim and send!
        const sendOrphaned = bucket.pendingCardState === 'pending'
          || (bucket.pendingCardState === 'sending' && (
            bucket.pendingCardOwner !== ownerId
            || bucket.pendingCardClaimedAt === null
            || now - bucket.pendingCardClaimedAt >= BOT_ROUND_NOTIFY_LEASE_MS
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
              nonce: bucket.pendingNonce,
              completedRounds: bucket.completedRounds,
              budgetRounds: effectiveBudget,
              heldCount: held.heldCount,
              overflow: held.overflow,
              duplicate: held.duplicate,
            };
          }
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
            nonce: bucket.pendingNonce,
            targetMessageId,
            replyInThread: bucket.pendingCardReplyInThread,
            peerName: bucket.pendingPeerName ?? undefined,
            completedRounds: bucket.completedRounds,
            budgetRounds: effectiveBudget,
            continueStep,
            heldCount: held.heldCount,
            coalescedWithLocalPeerCard: false,
          };
        }

        bucket.updatedAt = now;
        this.upsertBucket(bucket);
        return {
          decision: 'confirm_held',
          topicKey,
          nonce: bucket.pendingNonce,
          completedRounds: bucket.completedRounds,
          budgetRounds: effectiveBudget,
          heldCount: held.heldCount,
          overflow: held.overflow,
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
        nonce,
        targetMessageId,
        replyInThread: targetReplyInThread,
        peerName: targetPeerName ?? undefined,
        completedRounds: bucket.completedRounds,
        budgetRounds: effectiveBudget,
        continueStep,
        heldCount: held.heldCount,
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

  /** Confirm that the single pause notice for this pause cycle was accepted by Feishu. */
  markPauseNoticeSent(appId: string, chatId: string, topicKey: string, peerKey: string): boolean {
    return this.withWriteTransaction(() => {
      const a = safeToken(appId);
      const c = safeToken(chatId);
      const p = safeToken(peerKey);
      const bucket = this.readBucket(a, c, topicKey, p);
      if (!bucket || !bucket.stoppedUntilHuman) return false;
      bucket.pauseNoticeSent = true;
      bucket.pauseNoticeState = 'sent';
      bucket.pauseNoticeOwner = null;
      bucket.pauseNoticeClaimedAt = null;
      this.upsertBucket(bucket);
      return true;
    });
  }

  /**
   * Release pause-notice sending ownership when delivery was skipped (e.g.
   * ingress-gap backfill) or transiently failed, while keeping
   * `stoppedUntilHuman = true` so the bot stays paused and delivers the notice
   * once on retry, restart recovery, or next live trigger.
   */
  rollbackPauseNotice(appId: string, chatId: string, topicKey: string, peerKey: string): boolean {
    return this.withWriteTransaction(() => {
      const a = safeToken(appId);
      const c = safeToken(chatId);
      const p = safeToken(peerKey);
      const bucket = this.readBucket(a, c, topicKey, p);
      if (!bucket || !bucket.stoppedUntilHuman) return false;
      if (bucket.pauseNoticeState === 'sent' && !bucket.pauseNoticeSent) return false;
      if (bucket.pauseNoticeState === 'none') return false;
      bucket.pauseNoticeSent = false;
      bucket.pauseNoticeState = 'pending';
      bucket.pauseNoticeOwner = null;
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
  }): PendingOutboundNotification[] {
    const a = safeToken(input.appId);
    const ownerId = input.ownerId ?? DEFAULT_PROCESS_OWNER_ID;
    const now = input.now ?? Date.now();
    return this.withWriteTransaction(() => {
      const rows = this.stmt(`
        SELECT * FROM bot_round_buckets
        WHERE app_id = ?
          AND (
            (pending_nonce IS NOT NULL AND pending_card_state IN ('pending', 'sending'))
            OR (stopped_until_human = 1 AND pause_notice_state IN ('pending', 'sending'))
          )
      `).all(a) as BucketRow[];

      const out: PendingOutboundNotification[] = [];
      for (const raw of rows) {
        const bucket = rowToBucket(raw);
        const liveMode = input.getPolicyMode?.(bucket.chatId);

        // 1) Pending/orphaned confirm card
        if (bucket.pendingNonce && (bucket.pendingCardState === 'pending' || bucket.pendingCardState === 'sending')) {
          const expired = bucket.pendingCreatedAt !== null && now - bucket.pendingCreatedAt >= BOT_ROUND_PENDING_TTL_MS;
          if (expired || (liveMode && liveMode !== 'confirm')) {
            this.clearPendingOnBucket(a, bucket);
            bucket.updatedAt = now;
            this.upsertBucket(bucket);
          } else {
            const ownedLive = bucket.pendingCardState === 'sending'
              && bucket.pendingCardOwner === ownerId
              && bucket.pendingCardClaimedAt !== null
              && now - bucket.pendingCardClaimedAt < BOT_ROUND_NOTIFY_LEASE_MS;
            if (!ownedLive) {
              const peerSent = this.findActivePeerSentCard(bucket.peerAppId, a, bucket.chatId, bucket.topicKey, now);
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
                if (!targetMessageId) {
                  this.clearPendingOnBucket(a, bucket);
                  bucket.updatedAt = now;
                  this.upsertBucket(bucket);
                } else {
                  bucket.pendingCardState = 'sending';
                  bucket.pendingCoalesced = false;
                  bucket.pendingCardOwner = ownerId;
                  bucket.pendingCardClaimedAt = now;
                  bucket.pendingCardTargetMessageId = targetMessageId;
                  bucket.updatedAt = now;
                  this.upsertBucket(bucket);
                  const continueStep = bucket.pendingMaxRounds ?? BOT_ROUND_DEFAULT_MAX_ROUNDS;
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
                    budgetRounds: bucket.budgetRounds ?? continueStep,
                    continueStep,
                    heldCount: Math.max(1, heldCount),
                  });
                }
              }
            }
          }
        }

        // 2) Pending/orphaned pause notice
        if (bucket.stoppedUntilHuman && (bucket.pauseNoticeState === 'pending' || bucket.pauseNoticeState === 'sending')) {
          if (liveMode && liveMode !== 'pause') {
            // Policy changed away from pause; do not emit stale pause notice.
            this.clearPauseNoticeFields(bucket);
            bucket.updatedAt = now;
            this.upsertBucket(bucket);
          } else {
            const ownedLive = bucket.pauseNoticeState === 'sending'
              && bucket.pauseNoticeOwner === ownerId
              && bucket.pauseNoticeClaimedAt !== null
              && now - bucket.pauseNoticeClaimedAt < BOT_ROUND_NOTIFY_LEASE_MS;
            if (!ownedLive && bucket.pauseNoticeTargetMessageId) {
              if (bucket.pauseSeq <= 0) bucket.pauseSeq = this.nextTxSeq();
              bucket.pauseNoticeState = 'sending';
              bucket.pauseNoticeSent = false;
              bucket.pauseNoticeOwner = ownerId;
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
    now?: number;
  }): ReleaseAdmittedTurnResult {
    const appId = safeToken(input.appId);
    const triggerMessageId = safeToken(input.triggerMessageId);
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
      const peerKey = String(row.peer_key);
      this.stmt(`
        UPDATE bot_round_admitted_turns
        SET state = 'released', settled_at = ?
        WHERE app_id = ? AND trigger_message_id = ? AND state = 'in_flight'
      `).run(now, appId, triggerMessageId);
      const hasDeferredInFlight = this.hasDeferredInFlightRows(appId, topicKey, peerKey);
      return { released: true, chatId, topicKey, peerKey, hasDeferredInFlight };
    });
  }

  /**
   * On daemon startup, release any `in_flight` turns owned by dead previous
   * processes (or past `BOT_ROUND_IN_FLIGHT_TTL_MS`) and return all buckets
   * that currently hold deferred in-flight messages needing promotion/replay.
   */
  releaseOrphanedInFlightTurns(input: {
    appId: string;
    ownerId?: string;
    now?: number;
  }): Array<{ chatId: string; topicKey: string; peerKey: string }> {
    const appId = safeToken(input.appId);
    const ownerId = input.ownerId ?? DEFAULT_PROCESS_OWNER_ID;
    const now = input.now ?? Date.now();
    return this.withWriteTransaction(() => {
      this.stmt(`
        UPDATE bot_round_admitted_turns
        SET state = 'released', settled_at = ?
        WHERE app_id = ? AND state = 'in_flight'
          AND ((owner_id IS NOT NULL AND owner_id != ?) OR admitted_at <= ?)
      `).run(now, appId, ownerId, now - BOT_ROUND_IN_FLIGHT_TTL_MS);

      const deferredBuckets = this.stmt(`
        SELECT DISTINCT chat_id, topic_key, peer_key
        FROM bot_round_held_messages
        WHERE app_id = ? AND approved = 0 AND wait_kind = 'in_flight'
      `).all(appId) as Array<{ chat_id?: unknown; topic_key?: unknown; peer_key?: unknown }>;

      return deferredBuckets.map(r => ({
        chatId: String(r.chat_id ?? ''),
        topicKey: String(r.topic_key ?? ''),
        peerKey: String(r.peer_key ?? ''),
      })).filter(b => b.chatId && b.topicKey && b.peerKey);
    });
  }

  /**
   * Evaluate deferred burst triggers (`wait_kind = 'in_flight'`) once an
   * in-flight turn completes, releases without reply, or is reclaimed on boot.
   *
   * - If budget slots are now free: promotes up to `availableSlots` deferred rows
   *   to `approved = 1, is_local_approval = 1` for durable lease-and-replay.
   * - If `completedRounds >= effectiveBudget`: transitions to `confirm` (attaching
   *   the deferred rows under `pendingNonce` and claiming card send) or `pause`.
   */
  promoteDeferredInFlight(input: {
    appId: string;
    chatId: string;
    topicKey: string;
    peerKey: string;
    policy: ResolvedBotRoundPolicy;
    ownerId?: string;
    now?: number;
  }): PromoteDeferredInFlightResult {
    const appId = safeToken(input.appId);
    const chatId = safeToken(input.chatId);
    const topicKey = input.topicKey;
    const peerKey = safeToken(input.peerKey);
    const ownerId = input.ownerId ?? DEFAULT_PROCESS_OWNER_ID;
    const now = input.now ?? Date.now();
    const deferredNonce = deferredInFlightNonce(topicKey, peerKey);

    return this.withWriteTransaction(() => {
      const bucket = this.readBucket(appId, chatId, topicKey, peerKey)
        ?? this.emptyBucket(appId, chatId, topicKey, peerKey, now);

      const rawRows = this.stmt(`
        SELECT message_id, payload_json, held_at, held_seq, reply_in_thread, peer_name
        FROM bot_round_held_messages
        WHERE app_id = ? AND nonce = ? AND approved = 0 AND wait_kind = 'in_flight'
        ORDER BY seq ASC
      `).all(appId, deferredNonce) as Array<Record<string, unknown>>;
      if (rawRows.length === 0) return { kind: 'none' };

      const validRows: Array<{
        messageId: string;
        payloadJson: string;
        heldAt: number;
        heldSeq: number;
        replyInThread: boolean;
        peerName?: string;
      }> = [];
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
            .run(appId, deferredNonce, msgId);
          continue;
        }
        validRows.push({
          messageId: msgId,
          payloadJson: row.payload_json,
          heldAt,
          heldSeq,
          replyInThread: Number(row.reply_in_thread) !== 0,
          peerName: typeof row.peer_name === 'string' && row.peer_name ? row.peer_name : undefined,
        });
      }
      if (validRows.length === 0) return { kind: 'none' };

      if (bucket.stoppedUntilHuman) {
        this.stmt('DELETE FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? AND approved = 0')
          .run(appId, deferredNonce);
        return { kind: 'none' };
      }

      const promoteRowsForReplay = (rowsToPromote: typeof validRows): PromoteDeferredInFlightResult => {
        const replayNonce = `in_flight_replay:${randomUUID()}`;
        let seq = 0;
        for (const r of rowsToPromote) {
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
            .run(appId, deferredNonce, r.messageId);
        }
        return { kind: 'replay', nonce: replayNonce, count: rowsToPromote.length };
      };

      if (input.policy.mode === 'unlimited' || bucket.exemptUntilHuman) {
        return promoteRowsForReplay(validRows);
      }

      const effectiveBudget = bucket.budgetRounds ?? input.policy.maxRounds;
      const inFlight = this.countActiveInFlight(appId, chatId, topicKey, peerKey, bucket, now);
      if (bucket.completedRounds + inFlight < effectiveBudget) {
        const slots = Math.max(1, effectiveBudget - (bucket.completedRounds + inFlight));
        return promoteRowsForReplay(validRows.slice(0, slots));
      }

      if (bucket.completedRounds < effectiveBudget) {
        return { kind: 'still_waiting' };
      }

      // completedRounds >= effectiveBudget -> transition deferred triggers to governance!
      const first = validRows[0]!;
      if (input.policy.mode === 'pause') {
        this.stmt('DELETE FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? AND approved = 0')
          .run(appId, deferredNonce);
        if (bucket.pendingNonce !== null) {
          this.clearPendingOnBucket(appId, bucket);
        }
        const pauseSeq = bucket.pauseSeq > 0 ? bucket.pauseSeq : this.nextTxSeq();
        const needsNotice = bucket.pauseNoticeState !== 'sent';
        bucket.stoppedUntilHuman = true;
        bucket.pauseSeq = pauseSeq;
        if (needsNotice) {
          bucket.pauseNoticeSent = false;
          bucket.pauseNoticeState = 'sending';
          bucket.pauseNoticeOwner = ownerId;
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
            }
          : { kind: 'none' };
      }

      // mode === 'confirm'
      const continueStep = bucket.pendingMaxRounds ?? (input.policy.maxRounds || BOT_ROUND_DEFAULT_MAX_ROUNDS);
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
    });
  }

  /**
   * Non-destructively lease `approved = 1` held messages for `appId` (both local
   * self-approved rows and co-hosted peer approved rows).
   *
   * Rows remain durably in SQLite until the caller completes durable delivery
   * and calls `ackApprovedHeldMessage`. If delivery fails or the process crashes,
   * `releaseApprovedHeldMessageClaim` or restart recovery (`ownerId` change /
   * lease expiry) makes the row immediately reclaimable without message loss.
   *
   * Built-in invariants enforced atomically inside `BEGIN IMMEDIATE`:
   *  - drops rows expired past 24h TTL (`held_at` or `approved_at`),
   *  - drops rows already `in_flight` or `completed` (at-most-once deduplication),
   *  - drops rows whose bucket is missing, stopped/paused, or human-reset after hold
   *    (ordered by monotonic `human_reset_seq > held_seq` even within same ms),
   *  - runs optional `options.evaluateRow` for live auth/policy re-verification.
   */
  leaseApprovedHeldMessages(
    appId: string,
    nonce?: string,
    options?: LeaseApprovedHeldOptions,
  ): LeasedApprovedHeldMessage[] {
    const a = safeToken(appId);
    const now = options?.now ?? Date.now();
    const ownerId = options?.ownerId ?? DEFAULT_PROCESS_OWNER_ID;
    const leaseMs = options?.leaseMs ?? BOT_ROUND_CLAIM_LEASE_MS;
    const claimToken = randomUUID();

    return this.withWriteTransaction(() => {
      const rows = nonce
        ? (this.stmt(`
            SELECT nonce, message_id, chat_id, topic_key, peer_key, payload_json, held_at, held_seq,
                   approved_at, approved_by_union_id, approved_action,
                   peer_prior_budget, peer_prior_exempt, is_local_approval,
                   claim_token, claimed_at, claim_owner
            FROM bot_round_held_messages
            WHERE app_id = ? AND nonce = ? AND approved = 1
            ORDER BY seq ASC
          `).all(a, nonce) as Array<Record<string, unknown>>)
        : (this.stmt(`
            SELECT nonce, message_id, chat_id, topic_key, peer_key, payload_json, held_at, held_seq,
                   approved_at, approved_by_union_id, approved_action,
                   peer_prior_budget, peer_prior_exempt, is_local_approval,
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
        const rowNonce = String(row.nonce ?? '');
        const messageId = String(row.message_id ?? '');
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
        const peerPriorExempt = row.peer_prior_exempt == null ? null : Number(row.peer_prior_exempt);
        const isLocalApproval = Number(row.is_local_approval) === 1;
        const existingToken = typeof row.claim_token === 'string' && row.claim_token ? row.claim_token : null;
        const existingClaimedAt = row.claimed_at == null ? null : Number(row.claimed_at);
        const existingOwner = typeof row.claim_owner === 'string' && row.claim_owner ? row.claim_owner : null;

        // Skip rows actively leased by THIS live process within the lease window.
        // Rows leased by a dead previous process (`existingOwner !== ownerId`) or
        // expired lease (`now - existingClaimedAt >= leaseMs`) are immediately reclaimable.
        if (
          existingToken
          && existingOwner === ownerId
          && existingClaimedAt !== null
          && now - existingClaimedAt < leaseMs
        ) {
          continue;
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

      const hasDeferredInFlight = this.hasDeferredInFlightRows(appId, topicKey, peerKey);

      if (isBeforeHumanReset(admittedSeq, admittedAt, bucket)) {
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
   * prematurely. Callers must lease, deliver durably, and ACK each approved row.
   */
  resolveConfirmAction(input: {
    appId: string;
    chatId: string;
    topicKey: string;
    peerKey: string;
    nonce: string;
    action: BotRoundConfirmAction;
    cardMessageId?: string;
    /** Live resolved policy mode for this (appId, chatId); if no longer `'confirm'`, stale cards fail closed. */
    currentPolicyMode?: BotRoundMode;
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
      // Fail closed when a Feishu card message_id was recorded: a missing or
      // mismatched callback message_id must never pass.
      if (
        bucket.pendingCardMessageId
        && (!input.cardMessageId || bucket.pendingCardMessageId !== input.cardMessageId)
      ) {
        return { ok: false, reason: 'card_mismatch' };
      }
      if (input.currentPolicyMode && input.currentPolicyMode !== 'confirm') {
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
      const peerName = bucket.pendingPeerName ?? undefined;
      const approvedByUnionId = typeof input.operatorUnionId === 'string' && input.operatorUnionId.trim()
        ? input.operatorUnionId.trim()
        : null;

      let localHeldCount = 0;
      if (input.action === 'stop') {
        this.stmt('DELETE FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? AND approved = 0')
          .run(appId, input.nonce);
        this.stmt('DELETE FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? AND approved = 0')
          .run(appId, deferredInFlightNonce(input.topicKey, peerKey));
      } else {
        // Keep local held rows DURABLY in SQLite (`approved = 1, is_local_approval = 1`)
        // capped to `step` on `continue` so burst held messages cannot overshoot `step`
        // AND crashes/replay errors between commit and delivery never lose messages!
        const localIds = this.stmt(`
          SELECT message_id FROM bot_round_held_messages
          WHERE app_id = ? AND nonce = ? AND approved = 0
          ORDER BY seq ASC
        `).all(appId, input.nonce) as Array<{ message_id?: unknown }>;
        const cap = input.action === 'continue' ? Math.max(1, step) : BOT_ROUND_MAX_HELD_MESSAGES;
        const keepLocalIds = localIds.map(r => String(r.message_id ?? '')).filter(Boolean).slice(0, cap);
        const dropLocalIds = localIds.map(r => String(r.message_id ?? '')).filter(id => id && !keepLocalIds.includes(id));
        for (const id of dropLocalIds) {
          this.stmt('DELETE FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? AND message_id = ? AND approved = 0')
            .run(appId, input.nonce, id);
        }
        if (keepLocalIds.length > 0) {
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
            WHERE app_id = ? AND nonce = ? AND approved = 0
          `).run(now, approvedByUnionId, input.action, appId, input.nonce);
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
        if (!peer || peer.mode === 'unlimited') return peerReplayTargets;

        const peerAppId = targetPeerAppId;
        const peerRows = this.stmt(`
          SELECT * FROM bot_round_buckets
          WHERE app_id = ? AND chat_id = ? AND topic_key = ?
            AND peer_app_id = ?
        `).all(peerAppId, chatId, input.topicKey, appId) as BucketRow[];
        for (const rawRow of peerRows) {
          const peerBucket = rowToBucket(rawRow);
          const peerBudget = peerBucket.budgetRounds ?? peer.maxRounds;
          const priorBudget = peerBucket.budgetRounds;
          const priorExempt = peerBucket.exemptUntilHuman ? 1 : 0;
          const hasPending = peerBucket.pendingNonce !== null;
          const nearOrAtLimit = peerBucket.completedRounds >= Math.max(1, peerBudget - 1);
          const participated = peerBucket.completedRounds > 0 || hasPending;
          if (!participated) continue;

          let peerStep = Math.min(step, peer.maxRounds || BOT_ROUND_DEFAULT_MAX_ROUNDS);
          if (input.action === 'continue') {
            if (peer.mode !== 'confirm') continue;
            if (!nearOrAtLimit && !hasPending) continue;
            peerBucket.budgetRounds = Math.max(peerBudget, peerBucket.completedRounds + peerStep);
            peerBucket.stoppedUntilHuman = false;
            this.clearPauseNoticeFields(peerBucket);
          } else if (input.action === 'exempt') {
            if (peer.mode !== 'confirm') continue;
            peerBucket.exemptUntilHuman = true;
            peerBucket.stoppedUntilHuman = false;
            this.clearPauseNoticeFields(peerBucket);
            peerStep = BOT_ROUND_MAX_HELD_MESSAGES;
          } else {
            peerBucket.stoppedUntilHuman = true;
            peerBucket.pauseNoticeSent = true;
            peerBucket.pauseNoticeState = 'sent';
            peerBucket.pauseNoticeOwner = null;
            peerBucket.pauseNoticeClaimedAt = null;
          }

          if (hasPending && peerBucket.pendingNonce) {
            const peerNonce = peerBucket.pendingNonce;
            if (input.action === 'stop') {
              this.stmt('DELETE FROM bot_round_held_messages WHERE app_id = ? AND nonce = ?')
                .run(peerAppId, peerNonce);
            } else {
              const pIds = this.stmt(`
                SELECT message_id FROM bot_round_held_messages
                WHERE app_id = ? AND nonce = ? AND approved = 0
                ORDER BY seq ASC
              `).all(peerAppId, peerNonce) as Array<{ message_id?: unknown }>;
              const keepIds = pIds
                .map(r => String(r.message_id ?? ''))
                .filter(Boolean)
                .slice(0, Math.max(1, peerStep));
              const dropIds = pIds
                .map(r => String(r.message_id ?? ''))
                .filter(id => id && !keepIds.includes(id));
              for (const id of dropIds) {
                this.stmt('DELETE FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? AND message_id = ?')
                  .run(peerAppId, peerNonce, id);
              }
              if (keepIds.length > 0) {
                this.stmt(`
                  UPDATE bot_round_held_messages
                  SET approved = 1,
                      approved_at = ?,
                      approved_by_union_id = ?,
                      approved_action = ?,
                      peer_prior_budget = ?,
                      peer_prior_exempt = ?,
                      is_local_approval = 0,
                      wait_kind = 'confirm',
                      claim_token = NULL,
                      claimed_at = NULL,
                      claim_owner = NULL
                  WHERE app_id = ? AND nonce = ? AND approved = 0
                `).run(now, approvedByUnionId, input.action, priorBudget, priorExempt, peerAppId, peerNonce);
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
        const base = Math.max(bucket.completedRounds, bucket.budgetRounds ?? 0);
        const newBudget = base + step;
        bucket.budgetRounds = newBudget;
        bucket.stoppedUntilHuman = false;
        this.clearPauseNoticeFields(bucket);
        this.upsertBucket(bucket);
        const peerReplayTargets = syncCoHostedPeers();
        return {
          ok: true,
          action: 'continue',
          completedRounds: bucket.completedRounds,
          newBudget,
          continueStep: step,
          peerName,
          ...(localHeldCount > 0 ? { localNonce: input.nonce } : {}),
          localHeldCount,
          ...(peerReplayTargets.length > 0 ? { peerReplayTargets } : {}),
        };
      }

      if (input.action === 'exempt') {
        bucket.exemptUntilHuman = true;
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
          ...(peerReplayTargets.length > 0 ? { peerReplayTargets } : {}),
        };
      }

      // action === 'stop'
      bucket.stoppedUntilHuman = true;
      bucket.pauseNoticeSent = true;
      bucket.pauseNoticeState = 'sent';
      bucket.pauseNoticeOwner = null;
      bucket.pauseNoticeClaimedAt = null;
      this.upsertBucket(bucket);
      syncCoHostedPeers();
      return {
        ok: true,
        action: 'stop',
        completedRounds: bucket.completedRounds,
        peerName,
        localHeldCount: 0,
      };
    });
  }

  /**
   * Reset all bot-round counters, pending cards, held messages, and pause/stop
   * flags in `(appId, chatId, topicKey)` when a trusted human sends a normal
   * message in that topic. Other topics and chats are completely untouched.
   *
   * Advances `human_reset_seq` via the monotonic transaction counter so late
   * replies from turns admitted in the exact same millisecond before this reset
   * are strictly excluded from the new cycle.
   */
  resetTopicOnHumanMessage(input: {
    appId: string;
    chatId: string;
    rootId: string | undefined;
    now?: number;
  }): number {
    const appId = safeToken(input.appId);
    const chatId = safeToken(input.chatId);
    const topicKey = botRoundTopicKey(chatId, input.rootId);
    const now = input.now ?? Date.now();

    return this.withWriteTransaction(() => {
      const resetSeq = this.nextTxSeq();

      this.stmt(`
        DELETE FROM bot_round_held_messages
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
          exempt_until_human = 0,
          stopped_until_human = 0,
          pause_notice_sent = 0,
          pause_notice_state = 'none',
          pause_notice_owner = NULL,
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

  /** Read-only snapshot for tests and diagnostics. */
  inspectBucket(appId: string, chatId: string, rootId: string | undefined, peerKey: string): BotRoundBucketSnapshot | undefined {
    return this.readBucket(
      safeToken(appId),
      safeToken(chatId),
      botRoundTopicKey(safeToken(chatId), rootId),
      safeToken(peerKey),
    );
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
    const row = this.stmt(`
      SELECT COUNT(*) AS cnt FROM bot_round_admitted_turns
      WHERE app_id = ? AND chat_id = ? AND topic_key = ? AND peer_key = ? AND state = 'in_flight'
    `).get(a, c, botRoundTopicKey(c, rootId), safeToken(peerKey)) as { cnt?: unknown } | undefined;
    return Number(row?.cnt ?? 0);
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
    now?: number;
  },
): ReleaseAdmittedTurnResult {
  if (!existsSync(join(dataDir, BOT_ROUND_GUARD_DB_FILENAME))) {
    return { released: false, hasDeferredInFlight: false };
  }
  return getBotRoundGuardStore(dataDir).releaseAdmittedTurn(input);
}

export function __resetBotRoundGuardStoresForTest(): void {
  for (const store of storesByDir.values()) {
    try { store.close(); } catch { /* ignore */ }
  }
  storesByDir.clear();
}
