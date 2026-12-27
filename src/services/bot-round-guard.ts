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
 * Counting semantics ("A asks → B delivers an effective final reply = 1 round"):
 *  1. Only admitted bot triggers enter `bot_round_admitted_turns`.
 *  2. Only an effective final reply (non-progress, non-failed, non-empty-notice,
 *     non-detoured, with a confirmed provider `replyMessageId`) calls
 *     `recordEffectiveReply`, incrementing `completed_rounds` at most ONCE per
 *     `triggerMessageId` (`bot_round_completed_turns` primary key deduplication).
 *  3. Duplicate webhook events, retries, progress cards, unanswered/aborted
 *     turns, and replayed triggers never double-count.
 *  4. Rounds 1..N (`completed_rounds < effectiveBudget`) run uninterrupted.
 *     When the (N+1)th trigger arrives (`completed_rounds >= effectiveBudget`):
 *       - `confirm` mode holds the trigger (capped at `MAX_HELD_ROUND_MESSAGES`
 *         per pending card, 64 KiB per payload) and emits at most ONE pending
 *         interactive card per bucket (with nonce + card message ID + 24h TTL).
 *       - `pause` mode pauses the bucket until a trusted human speaks in the
 *         topic, emitting at most ONE pause notice per pause cycle.
 *  5. A trusted human speaking in the topic resets all sender buckets for that
 *     `(appId, chatId, topicKey)` and clears any pending cards/held messages;
 *     in-flight replies from turns admitted before `human_reset_at` do not
 *     pollute the fresh cycle.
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

const SAFE_TOKEN = /^[A-Za-z0-9_.:-]{1,160}$/;

function safeToken(raw: string | undefined | null, fallback = '-'): string {
  const trimmed = (raw ?? '').trim();
  return trimmed && SAFE_TOKEN.test(trimmed) ? trimmed : fallback;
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
  pendingNonce: string | null;
  pendingCardMessageId: string | null;
  pendingCreatedAt: number | null;
  pendingMaxRounds: number | null;
  pendingPeerName: string | null;
  pendingCoalesced: boolean;
  humanResetAt: number;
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
      decision: 'confirm_new';
      topicKey: string;
      nonce: string;
      completedRounds: number;
      budgetRounds: number;
      continueStep: number;
      heldCount: number;
      /** True when another local bot just emitted an active confirm card on the same topic within the coalesce window. */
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
  approvedAt: number | null;
  approvedByUnionId: string | null;
  approvedAction: BotRoundConfirmAction | null;
  payload: unknown;
}

export type ApprovedHeldMessageDecision = 'allow' | 'drop' | 'drop_and_revert_grant' | 'defer';

export interface ClaimApprovedHeldOptions {
  now?: number;
  /**
   * Optional live policy/auth re-validator called inside the atomic SQLite claim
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
      heldPayloads: unknown[];
      /** Co-hosted peer buckets that have approved held messages ready to be claimed and replayed by their owning daemon. */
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
}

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
  pending_nonce: unknown;
  pending_card_message_id: unknown;
  pending_created_at: unknown;
  pending_max_rounds: unknown;
  pending_peer_name: unknown;
  pending_coalesced?: unknown;
  human_reset_at: unknown;
  updated_at: unknown;
}

function rowToBucket(row: BucketRow): BotRoundBucketSnapshot {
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
    pauseNoticeSent: Number(row.pause_notice_sent) === 1,
    pendingNonce: row.pending_nonce == null ? null : String(row.pending_nonce),
    pendingCardMessageId: row.pending_card_message_id == null ? null : String(row.pending_card_message_id),
    pendingCreatedAt: row.pending_created_at == null ? null : Number(row.pending_created_at),
    pendingMaxRounds: row.pending_max_rounds == null ? null : Number(row.pending_max_rounds),
    pendingPeerName: row.pending_peer_name == null ? null : String(row.pending_peer_name),
    pendingCoalesced: Number(row.pending_coalesced) === 1,
    humanResetAt: Number(row.human_reset_at) || 0,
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
          pending_nonce TEXT,
          pending_card_message_id TEXT,
          pending_created_at INTEGER,
          pending_max_rounds INTEGER,
          pending_peer_name TEXT,
          pending_coalesced INTEGER NOT NULL DEFAULT 0,
          human_reset_at INTEGER NOT NULL DEFAULT 0,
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
          approved INTEGER NOT NULL DEFAULT 0,
          approved_at INTEGER,
          approved_by_union_id TEXT,
          approved_action TEXT,
          peer_prior_budget INTEGER,
          peer_prior_exempt INTEGER,
          PRIMARY KEY (app_id, nonce, message_id)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS idx_bot_round_held_topic
          ON bot_round_held_messages (app_id, chat_id, topic_key);
      `);
      // Idempotent additive migrations for pre-existing local SQLite stores.
      try { db.exec('ALTER TABLE bot_round_buckets ADD COLUMN pending_coalesced INTEGER NOT NULL DEFAULT 0;'); } catch { /* already present */ }
      try { db.exec('ALTER TABLE bot_round_buckets ADD COLUMN peer_app_id TEXT;'); } catch { /* already present */ }
      try { db.exec('ALTER TABLE bot_round_held_messages ADD COLUMN approved INTEGER NOT NULL DEFAULT 0;'); } catch { /* already present */ }
      try { db.exec('ALTER TABLE bot_round_held_messages ADD COLUMN approved_at INTEGER;'); } catch { /* already present */ }
      try { db.exec('ALTER TABLE bot_round_held_messages ADD COLUMN approved_by_union_id TEXT;'); } catch { /* already present */ }
      try { db.exec('ALTER TABLE bot_round_held_messages ADD COLUMN approved_action TEXT;'); } catch { /* already present */ }
      try { db.exec('ALTER TABLE bot_round_held_messages ADD COLUMN peer_prior_budget INTEGER;'); } catch { /* already present */ }
      try { db.exec('ALTER TABLE bot_round_held_messages ADD COLUMN peer_prior_exempt INTEGER;'); } catch { /* already present */ }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_bot_round_buckets_pair_pending
          ON bot_round_buckets (app_id, chat_id, topic_key, peer_app_id, pending_created_at);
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
        exempt_until_human, stopped_until_human, pause_notice_sent,
        pending_nonce, pending_card_message_id, pending_created_at,
        pending_max_rounds, pending_peer_name, pending_coalesced,
        human_reset_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (app_id, chat_id, topic_key, peer_key) DO UPDATE SET
        peer_app_id = excluded.peer_app_id,
        completed_rounds = excluded.completed_rounds,
        budget_rounds = excluded.budget_rounds,
        exempt_until_human = excluded.exempt_until_human,
        stopped_until_human = excluded.stopped_until_human,
        pause_notice_sent = excluded.pause_notice_sent,
        pending_nonce = excluded.pending_nonce,
        pending_card_message_id = excluded.pending_card_message_id,
        pending_created_at = excluded.pending_created_at,
        pending_max_rounds = excluded.pending_max_rounds,
        pending_peer_name = excluded.pending_peer_name,
        pending_coalesced = excluded.pending_coalesced,
        human_reset_at = excluded.human_reset_at,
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
      bucket.pendingNonce,
      bucket.pendingCardMessageId,
      bucket.pendingCreatedAt,
      bucket.pendingMaxRounds,
      bucket.pendingPeerName,
      bucket.pendingCoalesced ? 1 : 0,
      bucket.humanResetAt,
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
      pendingNonce: null,
      pendingCardMessageId: null,
      pendingCreatedAt: null,
      pendingMaxRounds: null,
      pendingPeerName: null,
      pendingCoalesced: false,
      humanResetAt: 0,
      updatedAt: now,
    };
  }

  private clearPendingOnBucket(appId: string, bucket: BotRoundBucketSnapshot): void {
    if (bucket.pendingNonce) {
      this.stmt('DELETE FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? AND approved = 0')
        .run(appId, bucket.pendingNonce);
    }
    bucket.pendingNonce = null;
    bucket.pendingCardMessageId = null;
    bucket.pendingCreatedAt = null;
    bucket.pendingMaxRounds = null;
    bucket.pendingPeerName = null;
    bucket.pendingCoalesced = false;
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
  ): { heldCount: number; duplicate: boolean; overflow: boolean } {
    const existing = this.stmt(
      'SELECT 1 FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? AND message_id = ?',
    ).get(appId, nonce, messageId);
    const countRow = this.stmt(
      'SELECT COUNT(*) AS cnt, COALESCE(MAX(seq), 0) AS max_seq FROM bot_round_held_messages WHERE app_id = ? AND nonce = ?',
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
    this.stmt(`
      INSERT INTO bot_round_held_messages (
        app_id, nonce, message_id, seq, chat_id, topic_key, peer_key, payload_json, held_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(appId, nonce, messageId, nextSeq, chatId, topicKey, peerKey, serialized, now);
    return { heldCount: count + 1, duplicate: false, overflow: false };
  }

  /**
   * Evaluate an authorized inbound bot trigger BEFORE dispatching it to the CLI.
   *
   * - If `policy.mode === 'unlimited'`, allows immediately without mutating state.
   * - If this exact `messageId` was already admitted or completed, allows idempotently.
   * - If `completedRounds < effectiveBudget`, admits and records `(appId, messageId)`
   *   so only a confirmed effective reply later increments `completedRounds`.
   * - Once `completedRounds >= effectiveBudget` (i.e. before round N+1 starts),
   *   enters either `confirm` (hold + single card) or `pause` (stop + single notice).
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
    now?: number;
  }): EvaluateInboundBotTriggerResult {
    const appId = safeToken(input.appId);
    const chatId = safeToken(input.chatId);
    const topicKey = botRoundTopicKey(chatId, input.rootId);
    const peerKey = safeToken(input.peerKey);
    const messageId = safeToken(input.messageId);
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

      // Idempotency guard: duplicate webhook delivery or replay of an already-admitted
      // or already-completed trigger must never block or double-count.
      const alreadyAdmitted = this.stmt(
        'SELECT 1 FROM bot_round_admitted_turns WHERE app_id = ? AND trigger_message_id = ?',
      ).get(appId, messageId);
      const alreadyCompleted = this.stmt(
        'SELECT 1 FROM bot_round_completed_turns WHERE app_id = ? AND trigger_message_id = ?',
      ).get(appId, messageId);
      const bucket = this.readBucket(appId, chatId, topicKey, peerKey)
        ?? this.emptyBucket(appId, chatId, topicKey, peerKey, now);
      const explicitPeerAppId = input.peerAppId ? safeToken(input.peerAppId, '') : '';
      const inferredPeerAppId = !explicitPeerAppId && peerKey.startsWith('cli_') ? peerKey : '';
      const resolvedPeerAppId = explicitPeerAppId || inferredPeerAppId || bucket.peerAppId || null;
      if (resolvedPeerAppId && resolvedPeerAppId !== appId) {
        bucket.peerAppId = resolvedPeerAppId;
      }

      if (alreadyAdmitted || alreadyCompleted) {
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
        // If previously paused during ingress-gap recovery or failed notice send,
        // emit the single pause notice on the first live trigger while staying paused.
        if (input.policy.mode === 'pause' && !bucket.pauseNoticeSent) {
          const effectiveBudget = bucket.budgetRounds ?? input.policy.maxRounds;
          bucket.pauseNoticeSent = true;
          bucket.updatedAt = now;
          this.upsertBucket(bucket);
          return {
            decision: 'pause',
            topicKey,
            completedRounds: bucket.completedRounds,
            budgetRounds: effectiveBudget,
            sendPauseNotice: true,
          };
        }
        return {
          decision: 'drop_stopped',
          topicKey,
          completedRounds: bucket.completedRounds,
        };
      }

      const recordAdmitted = (): void => {
        this.stmt(`
          INSERT OR IGNORE INTO bot_round_admitted_turns (
            app_id, trigger_message_id, chat_id, topic_key, peer_key, admitted_at
          ) VALUES (?, ?, ?, ?, ?, ?)
        `).run(appId, messageId, chatId, topicKey, peerKey, now);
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
      if (bucket.completedRounds < effectiveBudget) {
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

      // Reached budget (completedRounds >= effectiveBudget) -> before round N+1 starts!
      if (input.policy.mode === 'pause') {
        // Policy may have changed from `confirm` to `pause` while a card was pending:
        // retire any stale pending nonce and held rows so an old card cannot defeat pause.
        if (bucket.pendingNonce !== null) {
          this.clearPendingOnBucket(appId, bucket);
        }
        const sendPauseNotice = !bucket.pauseNoticeSent;
        bucket.stoppedUntilHuman = true;
        bucket.pauseNoticeSent = true;
        bucket.updatedAt = now;
        this.upsertBucket(bucket);
        return {
          decision: 'pause',
          topicKey,
          completedRounds: bucket.completedRounds,
          budgetRounds: effectiveBudget,
          sendPauseNotice,
        };
      }

      // mode === 'confirm'
      // Only coalesce against the EXACT participating counterpart local bot
      // (`resolvedPeerAppId`) when that bot has ALREADY confirmed-sent a
      // non-coalesced Feishu card facing `appId` on the exact same (chat, topic)
      // within the coalesce window. External bots and unrelated 3rd bots in the
      // same topic never coalesce.
      const peerPending = resolvedPeerAppId && resolvedPeerAppId !== appId
        ? (this.stmt(`
            SELECT app_id, pending_created_at FROM bot_round_buckets
            WHERE app_id = ? AND chat_id = ? AND topic_key = ?
              AND peer_app_id = ?
              AND pending_nonce IS NOT NULL
              AND pending_card_message_id IS NOT NULL
              AND pending_coalesced = 0
              AND pending_created_at IS NOT NULL
              AND pending_created_at > ?
            LIMIT 1
          `).get(resolvedPeerAppId, chatId, topicKey, appId, now - BOT_ROUND_DUAL_CARD_COALESCE_MS) as { app_id?: unknown } | undefined)
        : undefined;

      if (bucket.pendingNonce !== null) {
        const held = this.holdMessageForNonce(
          appId, bucket.pendingNonce, chatId, topicKey, peerKey, messageId, input.payload, now,
        );
        // Only promote buckets that explicitly entered coalesced state — never
        // conflate an in-flight/missing card receipt with a coalesced bucket.
        if (bucket.pendingCoalesced && !peerPending) {
          const continueStep = bucket.pendingMaxRounds ?? (input.policy.maxRounds || BOT_ROUND_DEFAULT_MAX_ROUNDS);
          bucket.pendingCoalesced = false;
          bucket.pendingCreatedAt = now;
          bucket.updatedAt = now;
          this.upsertBucket(bucket);
          return {
            decision: 'confirm_new',
            topicKey,
            nonce: bucket.pendingNonce,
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
      const coalesced = Boolean(peerPending);
      bucket.pendingNonce = nonce;
      bucket.pendingCardMessageId = null;
      bucket.pendingCreatedAt = now;
      bucket.pendingMaxRounds = continueStep;
      bucket.pendingPeerName = input.peerName?.trim() || null;
      bucket.pendingCoalesced = coalesced;
      bucket.updatedAt = now;
      this.upsertBucket(bucket);

      const held = this.holdMessageForNonce(
        appId, nonce, chatId, topicKey, peerKey, messageId, input.payload, now,
      );

      return {
        decision: 'confirm_new',
        topicKey,
        nonce,
        completedRounds: bucket.completedRounds,
        budgetRounds: effectiveBudget,
        continueStep,
        heldCount: held.heldCount,
        coalescedWithLocalPeerCard: coalesced,
      };
    });
  }

  /** Bind the Feishu interactive card message_id after send succeeds (for anti-forgery verification). */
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
      this.upsertBucket(bucket);
      return true;
    });
  }

  /** Roll back a pending card if sending it to Feishu failed so the bucket is never deadlocked. */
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
   * Release `pauseNoticeSent` when pause notice delivery was skipped (e.g.
   * ingress-gap recovery / primary) or transiently failed, while keeping
   * `stoppedUntilHuman = true` so the bot stays safely paused and delivers
   * the notice once on the next live trigger.
   */
  rollbackPauseNotice(appId: string, chatId: string, topicKey: string, peerKey: string): boolean {
    return this.withWriteTransaction(() => {
      const a = safeToken(appId);
      const c = safeToken(chatId);
      const p = safeToken(peerKey);
      const bucket = this.readBucket(a, c, topicKey, p);
      if (!bucket || !bucket.pauseNoticeSent) return false;
      bucket.pauseNoticeSent = false;
      this.upsertBucket(bucket);
      return true;
    });
  }

  /**
   * Atomically claim and delete approved held messages for a co-hosted peer
   * bot (called on daemon startup recovery or via `POST /api/bot-round-replay`).
   *
   * Enforces built-in SQLite invariants inside `BEGIN IMMEDIATE` before any
   * row is returned:
   *  - drops rows expired past 24h TTL (`held_at` or `approved_at`),
   *  - drops rows already admitted or completed (at-most-once deduplication),
   *  - drops rows whose bucket is missing, stopped/paused, or human-reset after `held_at`,
   *  - optionally runs `options.evaluateRow` for live auth/policy re-verification
   *    (supporting `'drop_and_revert_grant'` when an offline approval was revoked).
   */
  claimApprovedHeldMessages(
    appId: string,
    nonce?: string,
    options?: ClaimApprovedHeldOptions,
  ): unknown[] {
    const a = safeToken(appId);
    const now = options?.now ?? Date.now();
    return this.withWriteTransaction(() => {
      const rows = nonce
        ? (this.stmt(`
            SELECT nonce, message_id, chat_id, topic_key, peer_key, payload_json, held_at,
                   approved_at, approved_by_union_id, approved_action,
                   peer_prior_budget, peer_prior_exempt
            FROM bot_round_held_messages
            WHERE app_id = ? AND nonce = ? AND approved = 1
            ORDER BY seq ASC
          `).all(a, nonce) as Array<Record<string, unknown>>)
        : (this.stmt(`
            SELECT nonce, message_id, chat_id, topic_key, peer_key, payload_json, held_at,
                   approved_at, approved_by_union_id, approved_action,
                   peer_prior_budget, peer_prior_exempt
            FROM bot_round_held_messages
            WHERE app_id = ? AND approved = 1
            ORDER BY held_at ASC, seq ASC
          `).all(a) as Array<Record<string, unknown>>);

      const deleteRow = (rowNonce: string, messageId: string): void => {
        this.stmt('DELETE FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? AND message_id = ? AND approved = 1')
          .run(a, rowNonce, messageId);
      };

      const payloads: unknown[] = [];
      for (const row of rows) {
        const rowNonce = String(row.nonce ?? '');
        const messageId = String(row.message_id ?? '');
        const chatId = String(row.chat_id ?? '');
        const topicKey = String(row.topic_key ?? '');
        const peerKey = String(row.peer_key ?? '');
        const heldAt = Number(row.held_at) || 0;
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

        // Strict at-most-once deduplication against admitted/completed ledgers.
        const alreadyAdmitted = this.stmt(
          'SELECT 1 FROM bot_round_admitted_turns WHERE app_id = ? AND trigger_message_id = ?',
        ).get(a, messageId);
        const alreadyCompleted = this.stmt(
          'SELECT 1 FROM bot_round_completed_turns WHERE app_id = ? AND trigger_message_id = ?',
        ).get(a, messageId);
        if (alreadyAdmitted || alreadyCompleted) {
          deleteRow(rowNonce, messageId);
          continue;
        }

        // Reject rows whose bucket is missing, stopped/paused, or reset by a human after hold time.
        const bucket = this.readBucket(a, chatId, topicKey, peerKey);
        if (!bucket || bucket.stoppedUntilHuman || bucket.humanResetAt > heldAt) {
          deleteRow(rowNonce, messageId);
          continue;
        }

        const decision: ApprovedHeldMessageDecision = options?.evaluateRow
          ? options.evaluateRow({
              appId: a,
              nonce: rowNonce,
              messageId,
              chatId,
              topicKey,
              peerKey,
              heldAt,
              approvedAt,
              approvedByUnionId,
              approvedAction,
              payload,
            })
          : 'allow';

        if (decision === 'defer') continue;
        deleteRow(rowNonce, messageId);

        if (decision === 'drop_and_revert_grant') {
          if (approvedAt !== null && bucket.updatedAt === approvedAt) {
            bucket.budgetRounds = peerPriorBudget;
            if (peerPriorExempt !== null) {
              bucket.exemptUntilHuman = peerPriorExempt === 1;
            }
            bucket.updatedAt = now;
            this.upsertBucket(bucket);
          }
          continue;
        }
        if (decision === 'drop') continue;

        payloads.push(payload);
      }
      return payloads;
    });
  }

  /**
   * Record that an admitted bot-triggered turn produced an effective final reply.
   *
   * Idempotent by `(appId, triggerMessageId)`: duplicate final deliveries,
   * retries, or progress updates never double-count. Turns admitted before the
   * last human reset are retired without polluting the new cycle.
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
        SELECT chat_id, topic_key, peer_key, admitted_at
        FROM bot_round_admitted_turns
        WHERE app_id = ? AND trigger_message_id = ?
      `).get(appId, triggerMessageId) as {
        chat_id?: unknown;
        topic_key?: unknown;
        peer_key?: unknown;
        admitted_at?: unknown;
      } | null | undefined;
      if (!admitted) {
        return { recorded: false, reason: 'not_tracked' };
      }

      const chatId = String(admitted.chat_id);
      const topicKey = String(admitted.topic_key);
      const peerKey = String(admitted.peer_key);
      const admittedAt = Number(admitted.admitted_at) || 0;

      const bucket = this.readBucket(appId, chatId, topicKey, peerKey)
        ?? this.emptyBucket(appId, chatId, topicKey, peerKey, now);

      this.stmt(`
        INSERT INTO bot_round_completed_turns (
          app_id, trigger_message_id, chat_id, topic_key, peer_key, reply_message_id, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(appId, triggerMessageId, chatId, topicKey, peerKey, replyMessageId, now);

      if (admittedAt < bucket.humanResetAt) {
        return {
          recorded: false,
          reason: 'stale_before_human_reset',
          completedRounds: bucket.completedRounds,
          chatId,
          topicKey,
          peerKey,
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
      };
    });
  }

  /**
   * Atomically verify nonce + card message id + TTL, consume the pending card,
   * apply the chosen action (`continue` / `exempt` / `stop`), and dequeue held
   * trigger payloads exactly once.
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
    /** Tenant-scoped union_id of the human who clicked the card (persisted on peer approved rows for live re-validation). */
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

      const heldRows = this.stmt(`
        SELECT payload_json FROM bot_round_held_messages
        WHERE app_id = ? AND nonce = ? AND approved = 0
        ORDER BY seq ASC
      `).all(appId, input.nonce) as Array<{ payload_json?: unknown }>;

      // Delete immediately inside the same write transaction so held messages
      // can NEVER be replayed twice under concurrent clicks or restarts.
      this.stmt('DELETE FROM bot_round_held_messages WHERE app_id = ? AND nonce = ? AND approved = 0')
        .run(appId, input.nonce);

      const step = bucket.pendingMaxRounds ?? BOT_ROUND_DEFAULT_MAX_ROUNDS;
      const peerName = bucket.pendingPeerName ?? undefined;

      bucket.pendingNonce = null;
      bucket.pendingCardMessageId = null;
      bucket.pendingCreatedAt = null;
      bucket.pendingMaxRounds = null;
      bucket.pendingPeerName = null;
      bucket.pendingCoalesced = false;
      bucket.updatedAt = now;

      const parsedHeld: unknown[] = [];
      if (input.action !== 'stop') {
        for (const row of heldRows) {
          if (typeof row.payload_json !== 'string') continue;
          try {
            parsedHeld.push(JSON.parse(row.payload_json));
          } catch { /* ignore malformed row */ }
        }
      }
      // Cap continuation replay to `step` so a burst of held messages cannot
      // overshoot a small continuation step (e.g. N=1 with 3 held triggers).
      const heldPayloads = input.action === 'continue'
        ? parsedHeld.slice(0, Math.max(1, step))
        : parsedHeld;

      const syncCoHostedPeers = (): Array<{ appId: string; nonce: string }> => {
        const peerReplayTargets: Array<{ appId: string; nonce: string }> = [];
        if (!input.coHostedPeers || input.coHostedPeers.length === 0) return peerReplayTargets;
        // Strictly scope cross-bot sync to the exact participating counterpart
        // bot of THIS confirmation card (`bucket.peerAppId`), and only to that
        // counterpart's reverse bucket facing `appId` in this (chatId, topicKey).
        // Unrelated 3rd bots in the same topic and external bots are never touched.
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
            peerBucket.pauseNoticeSent = false;
          } else if (input.action === 'exempt') {
            if (peer.mode !== 'confirm') continue;
            peerBucket.exemptUntilHuman = true;
            peerBucket.stoppedUntilHuman = false;
            peerBucket.pauseNoticeSent = false;
            peerStep = BOT_ROUND_MAX_HELD_MESSAGES;
          } else {
            // stop: halt active local peer side of the same topic exchange too.
            peerBucket.stoppedUntilHuman = true;
            peerBucket.pauseNoticeSent = true;
          }

          if (hasPending && peerBucket.pendingNonce) {
            const peerNonce = peerBucket.pendingNonce;
            if (input.action === 'stop') {
              this.stmt('DELETE FROM bot_round_held_messages WHERE app_id = ? AND nonce = ?')
                .run(peerAppId, peerNonce);
            } else {
              // Keep held messages durable (`approved = 1`) along with approver &
              // prior-grant metadata so the owning peer daemon can re-verify live
              // auth/policy/TTL and claim atomically either via IPC or on restart.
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
                const approvedByUnionId = typeof input.operatorUnionId === 'string' && input.operatorUnionId.trim()
                  ? input.operatorUnionId.trim()
                  : null;
                this.stmt(`
                  UPDATE bot_round_held_messages
                  SET approved = 1,
                      approved_at = ?,
                      approved_by_union_id = ?,
                      approved_action = ?,
                      peer_prior_budget = ?,
                      peer_prior_exempt = ?
                  WHERE app_id = ? AND nonce = ? AND approved = 0
                `).run(now, approvedByUnionId, input.action, priorBudget, priorExempt, peerAppId, peerNonce);
                peerReplayTargets.push({ appId: peerAppId, nonce: peerNonce });
              }
            }
            peerBucket.pendingNonce = null;
            peerBucket.pendingCardMessageId = null;
            peerBucket.pendingCreatedAt = null;
            peerBucket.pendingMaxRounds = null;
            peerBucket.pendingPeerName = null;
            peerBucket.pendingCoalesced = false;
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
        bucket.pauseNoticeSent = false;
        this.upsertBucket(bucket);
        const peerReplayTargets = syncCoHostedPeers();
        return {
          ok: true,
          action: 'continue',
          completedRounds: bucket.completedRounds,
          newBudget,
          continueStep: step,
          peerName,
          heldPayloads,
          ...(peerReplayTargets.length > 0 ? { peerReplayTargets } : {}),
        };
      }

      if (input.action === 'exempt') {
        bucket.exemptUntilHuman = true;
        bucket.stoppedUntilHuman = false;
        bucket.pauseNoticeSent = false;
        this.upsertBucket(bucket);
        const peerReplayTargets = syncCoHostedPeers();
        return {
          ok: true,
          action: 'exempt',
          completedRounds: bucket.completedRounds,
          peerName,
          heldPayloads,
          ...(peerReplayTargets.length > 0 ? { peerReplayTargets } : {}),
        };
      }

      // action === 'stop'
      bucket.stoppedUntilHuman = true;
      bucket.pauseNoticeSent = true;
      this.upsertBucket(bucket);
      syncCoHostedPeers();
      return {
        ok: true,
        action: 'stop',
        completedRounds: bucket.completedRounds,
        peerName,
        heldPayloads: [],
      };
    });
  }

  /**
   * Reset all bot-round counters, pending cards, held messages, and pause/stop
   * flags in `(appId, chatId, topicKey)` when a trusted human sends a normal
   * message in that topic. Other topics and chats are completely untouched.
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
      this.stmt(`
        DELETE FROM bot_round_held_messages
        WHERE app_id = ? AND chat_id = ? AND topic_key = ?
      `).run(appId, chatId, topicKey);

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
          pending_nonce = NULL,
          pending_card_message_id = NULL,
          pending_created_at = NULL,
          pending_max_rounds = NULL,
          pending_peer_name = NULL,
          pending_coalesced = 0,
          human_reset_at = ?,
          updated_at = ?
        WHERE app_id = ? AND chat_id = ? AND topic_key = ?
      `).run(now, now, appId, chatId, topicKey);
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
 * disk before its turn runs (same-process or co-hosted sibling), so missing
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

export function __resetBotRoundGuardStoresForTest(): void {
  for (const store of storesByDir.values()) {
    try { store.close(); } catch { /* ignore */ }
  }
  storesByDir.clear();
}
