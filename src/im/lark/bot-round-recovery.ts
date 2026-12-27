/**
 * Live receiver-side re-verification, non-destructive lease/ACK replay,
 * in-flight burst draining, and outbound confirm-card / pause-notice crash
 * recovery for unattended bot-to-bot round governance.
 *
 * Shared across BOTH `durable-primary` (via `resumeBotRoundMessage` ->
 * `enqueuePrimary` with deterministic event IDs) and single-process standalone
 * mode (awaiting `processMessageEvent` before ACKing the SQLite outbox row).
 */
import { getBot } from '../../bot-registry.js';
import { isBotEntryDisabled } from '../../core/bot-entry-disabled.js';
import { resolveGroupChatPolicy } from '../../core/group-chat-policy.js';
import { localeForBot } from '../../i18n/index.js';
import { readBotAdminUnions } from '../../services/bot-admin-unions-store.js';
import {
  BOT_ROUND_CLAIM_LEASE_MS,
  getBotRoundGuardStore,
  type ApprovedHeldMessageDecision,
  type ApprovedHeldMessageMeta,
  type BotRoundGuardStore,
  type BotRoundTurnLiveness,
  type PairHumanResetRecord,
  type PendingOutboundNotification,
} from '../../services/bot-round-guard.js';
import { getSessionGroup } from '../../services/session-groups-store.js';
import { logger } from '../../utils/logger.js';
import { buildBotRoundConfirmCard, buildBotRoundPauseNoticeText } from './bot-round-confirm-card.js';
import { replyMessage } from './client.js';
import { evaluateBotTalk } from './event-dispatcher.js';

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
 * Tri-state runtime liveness probe for an admitted bot-round turn.
 *
 * - `'active'`: the trigger is currently executing or explicitly queued on a
 *   live session runtime (used both for live protection and for adopting
 *   surviving restored worker sessions after a daemon restart).
 * - `'terminated'`: POSITIVE terminal failure/cancellation/closed evidence
 *   exists for this exact trigger and it is no longer running.
 * - `'unknown'`: trigger is not yet visible in `activeSessions` (e.g., slow
 *   attachment download, lock wait, cold start, or preprocessing before
 *   `currentTurnId`/`pendingTurnId` registration). For a live owning daemon,
 *   `'unknown'` NEVER triggers premature budget release!
 */
/**
 * Collect ALL deduplicated active runtime turn IDs owned by a session — single
 * source of truth shared by BOTH `probeBotRoundTurnLiveness` AND confirmed
 * `closeSessionBody` cleanup so runtime fields can never drift out of sync.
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

export function probeBotRoundTurnLiveness(
  sessions: Iterable<BotRoundSessionProbeTarget>,
  appId: string,
  triggerMessageId: string,
): BotRoundTurnLiveness {
  let sawTerminated = false;
  for (const ds of sessions) {
    if (ds.larkAppId !== appId) continue;
    const activeIds = collectBotRoundActiveTurnIds(ds);

    const contexts = ds.session.turnReplyContexts;
    const matchesTrigger = (candidateTurnId: string | undefined): boolean => {
      if (!candidateTurnId) return false;
      if (candidateTurnId === triggerMessageId) return true;
      return contexts?.[candidateTurnId]?.sourceMessageId === triggerMessageId;
    };

    const hasLiveRuntime = ds.worker !== null
      || Boolean(ds.pendingTurnId)
      || Boolean(ds.remoteFollowUpQueued)
      || Boolean(ds.busySinceAt);
    if (hasLiveRuntime) {
      for (const tid of activeIds) {
        if (matchesTrigger(tid)) return 'active';
      }
    }

    // Positive terminal-without-reply evidence (never inferred from mere absence!).
    if (matchesTrigger(ds.session.lastFailedTurn?.turnId)) {
      sawTerminated = true;
    } else if (
      matchesTrigger(ds.session.lastTurn?.turnId)
      && (
        ds.session.lastTurn?.outcome === 'failed'
        || ds.session.lastTurn?.outcome === 'cancelled'
        || ds.session.lastTurn?.outcome === 'aborted'
        || ds.session.lastTurn?.outcome === 'unobserved'
      )
    ) {
      sawTerminated = true;
    } else if (ds.session.status === 'closed' && contexts) {
      for (const [tid, ctx] of Object.entries(contexts)) {
        if (tid === triggerMessageId || ctx?.sourceMessageId === triggerMessageId) {
          sawTerminated = true;
          break;
        }
      }
    }
  }
  return sawTerminated ? 'terminated' : 'unknown';
}

export interface EvaluateApprovedBotRoundRowDeps {
  dataDir: string;
}

/**
 * Live receiver-side cross-app human authorization check (reused for BOTH
 * co-hosted card approvals AND co-hosted pair human resets recorded while this
 * receiver was offline). Fail-closed whenever `blockedUsers` exist or
 * `humans !== 'open'` and `humanUnionId` is not a live verified bot admin.
 */
export function isBotRoundHumanAuthorizedOnReceiver(input: {
  appId: string;
  chatId: string;
  humanUnionId: string | null;
  dataDir: string;
}): boolean {
  let bot: ReturnType<typeof getBot>;
  try {
    bot = getBot(input.appId);
  } catch {
    return false;
  }
  if (!bot || bot.config.apiOnly === true || isBotEntryDisabled(bot.config)) {
    return false;
  }
  if (getSessionGroup(input.chatId)) {
    return false;
  }
  if (input.humanUnionId) {
    const adminUnions = readBotAdminUnions(input.dataDir, input.appId, bot.config.allowedUsers);
    if (adminUnions?.admins.has(input.humanUnionId)) {
      return true;
    }
  }
  const policy = resolveGroupChatPolicy(bot.config, input.chatId);
  const hasBlockedUsers = Boolean(bot.config.blockedUsers?.length || bot.resolvedBlockedUsers?.length);
  return policy.humans.effective === 'open' && !hasBlockedUsers;
}

/**
 * Re-verify live receiver authorization, policy, and payload isolation for an
 * `approved = 1` held message before allowing replay.
 */
export function evaluateApprovedBotRoundReplayRow(
  meta: ApprovedHeldMessageMeta,
  deps: EvaluateApprovedBotRoundRowDeps,
): ApprovedHeldMessageDecision {
  let bot: ReturnType<typeof getBot>;
  try {
    bot = getBot(meta.appId);
  } catch {
    return 'drop';
  }
  if (!bot || bot.config.apiOnly === true || isBotEntryDisabled(bot.config)) {
    return 'drop';
  }
  if (getSessionGroup(meta.chatId)) {
    return 'drop';
  }

  // Enforce strict payload-to-row chat & message isolation.
  const payload = meta.payload as {
    sender?: { sender_type?: unknown; sender_id?: { open_id?: unknown; union_id?: unknown; app_id?: unknown } };
    message?: { chat_id?: unknown; message_id?: unknown };
  } | null | undefined;
  const msgChatId = typeof payload?.message?.chat_id === 'string' ? payload.message.chat_id : undefined;
  const msgId = typeof payload?.message?.message_id === 'string' ? payload.message.message_id : undefined;
  if (!msgChatId || msgChatId !== meta.chatId || !msgId || msgId !== meta.messageId) {
    return 'drop';
  }

  const policy = resolveGroupChatPolicy(bot.config, meta.chatId);
  const roundMode = policy.botRounds.effective.mode;
  // Policy switched to `pause` while offline -> never replay (& revert sibling grant).
  if (roundMode === 'pause') {
    return meta.isLocalApproval ? 'drop' : 'drop_and_revert_grant';
  }

  // For sibling-approved rows (both `confirm` and `unlimited` modes!), re-verify
  // that the human who approved on the sibling bot is STILL authorized on THIS
  // receiver bot right now (catches revoked admin, newly added blockedUsers, or
  // reverse chat override; switching to `unlimited` never weakens this check).
  if (!meta.isLocalApproval && (roundMode === 'confirm' || meta.approvedAction !== null)) {
    const approverStillAuthorized = isBotRoundHumanAuthorizedOnReceiver({
      appId: meta.appId,
      chatId: meta.chatId,
      humanUnionId: meta.approvedByUnionId,
      dataDir: deps.dataDir,
    });
    if (!approverStillAuthorized) {
      return 'drop_and_revert_grant';
    }
  }

  // Re-verify that the sending bot is STILL authorized to talk in this group
  // (catches sender bot added to blockedUsers or `bots` switched back to restricted).
  const senderOpenId = typeof payload?.sender?.sender_id?.open_id === 'string'
    ? payload.sender.sender_id.open_id
    : undefined;
  const senderUnionId = typeof payload?.sender?.sender_id?.union_id === 'string'
    ? payload.sender.sender_id.union_id
    : undefined;
  const senderAppId = typeof payload?.sender?.sender_id?.app_id === 'string'
    ? payload.sender.sender_id.app_id
    : undefined;
  if (!senderOpenId && !senderUnionId && !senderAppId) {
    return 'drop';
  }
  const talk = evaluateBotTalk(meta.appId, meta.chatId, senderOpenId, senderUnionId, senderAppId);
  if (!talk.allowed) {
    return 'drop';
  }

  return 'allow';
}

export interface RecoverApprovedBotRoundHeldMessagesInput {
  appId: string;
  dataDir: string;
  nonce?: string;
  store?: BotRoundGuardStore;
  /** Must return true only when the receiver can genuinely accept/dispatch replayed messages. */
  isReady: () => boolean;
  /**
   * Deliver one approved held message durably.
   * Rows are leased ONE at a time with active delivery fencing and heartbeat
   * lease renewal; ACK (`DELETE`) runs ONLY after this callback resolves.
   */
  replayMessageEvent: (
    payload: unknown,
    meta: { larkAppId: string; messageId: string },
  ) => void | Promise<void>;
  now?: number | (() => number);
  ownerId?: string;
  leaseMs?: number;
  isOwnerAlive?: (ownerId: string, pid: number | null) => boolean;
  isPairResetAuthorized?: (reset: PairHumanResetRecord) => boolean;
}

export interface RecoverApprovedBotRoundHeldMessagesResult {
  ready: boolean;
  claimed: number;
  replayed: number;
  failed: number;
}

/**
 * Atomically validate, lease ONE row at a time with active-delivery fencing and
 * lease heartbeat renewal, durably dispatch, and ACK approved held messages for
 * `appId`. Leaves rows untouched in SQLite when `isReady()` is false or when
 * delivery throws/crashes before ACK, and never lets a concurrent live caller
 * or elapsed 30s lease clock double-dispatch a slow in-progress delivery.
 */
export async function recoverApprovedBotRoundHeldMessages(
  input: RecoverApprovedBotRoundHeldMessagesInput,
): Promise<RecoverApprovedBotRoundHeldMessagesResult> {
  if (!input.isReady()) {
    return { ready: false, claimed: 0, replayed: 0, failed: 0 };
  }
  const store = input.store ?? getBotRoundGuardStore(input.dataDir);
  const nowFn = typeof input.now === 'function'
    ? input.now
    : input.now !== undefined
      ? () => input.now as number
      : () => Date.now();
  const leaseMs = input.leaseMs ?? BOT_ROUND_CLAIM_LEASE_MS;
  const renewIntervalMs = Math.max(100, Math.floor(leaseMs / 3));
  const checkPairReset = input.isPairResetAuthorized
    ?? (reset => isBotRoundHumanAuthorizedOnReceiver({
      appId: reset.targetAppId,
      chatId: reset.chatId,
      humanUnionId: reset.humanUnionId,
      dataDir: input.dataDir,
    }));

  const attemptedKeys = new Set<string>();
  const replayedBuckets = new Map<string, { chatId: string; topicKey: string; peerKey: string }>();
  let claimed = 0;
  let replayed = 0;
  let failed = 0;

  for (;;) {
    const leased = store.leaseApprovedHeldMessages(input.appId, input.nonce, {
      now: nowFn(),
      ownerId: input.ownerId,
      leaseMs,
      limit: 1,
      excludeKeys: attemptedKeys,
      isOwnerAlive: input.isOwnerAlive,
      isPairResetAuthorized: checkPairReset,
      evaluateRow: meta => evaluateApprovedBotRoundReplayRow(meta, { dataDir: input.dataDir }),
    });
    if (leased.length === 0) break;
    const item = leased[0]!;
    claimed += 1;
    const rowKey = `${item.nonce}\0${item.messageId}`;
    attemptedKeys.add(rowKey);

    store.beginApprovedDelivery(input.appId, item.nonce, item.messageId, item.claimToken);
    const renewTimer = setInterval(() => {
      try {
        store.renewApprovedHeldMessageLease(
          input.appId, item.nonce, item.messageId, item.claimToken, nowFn(), input.ownerId,
        );
      } catch { /* ignore if store closed during shutdown */ }
    }, renewIntervalMs);
    renewTimer.unref?.();

    try {
      await input.replayMessageEvent(item.payload, {
        larkAppId: input.appId,
        messageId: item.messageId,
      });
      store.ackApprovedHeldMessage(input.appId, item.nonce, item.messageId, item.claimToken);
      replayed += 1;
      replayedBuckets.set(`${item.meta.chatId}\0${item.meta.topicKey}\0${item.meta.peerKey}`, {
        chatId: item.meta.chatId,
        topicKey: item.meta.topicKey,
        peerKey: item.meta.peerKey,
      });
    } catch (err) {
      store.releaseApprovedHeldMessageClaim(input.appId, item.nonce, item.messageId, item.claimToken);
      failed += 1;
      logger.warn(
        `[bot-round:${input.appId}] approved held message replay failed (retained for retry): `
        + `${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      clearInterval(renewTimer);
      store.endApprovedDelivery(input.appId, item.nonce, item.messageId, item.claimToken);
    }
  }

  // If this receiver is now in `unlimited` mode (hot-switched from `confirm`)
  // and still has preserved unapproved `confirm_overflow` rows on a bucket that
  // just replayed an approved slice, immediately surface the next confirm card
  // so qualified humans can confirm or stop those overflow rows without waiting
  // for a daemon restart.
  if (replayedBuckets.size > 0) {
    let botCfg: ReturnType<typeof getBot>['config'] | undefined;
    try {
      botCfg = getBot(input.appId).config;
    } catch { /* standalone unit test without bot registry */ }
    if (botCfg) {
      for (const b of replayedBuckets.values()) {
        const mode = resolveGroupChatPolicy(botCfg, b.chatId).botRounds.effective.mode;
        const rootIdForTopic = b.topicKey === `chat:${b.chatId}` ? undefined : b.topicKey;
        if (
          mode === 'unlimited'
          && store.countConfirmOverflowMessages(input.appId, b.chatId, rootIdForTopic, b.peerKey) > 0
        ) {
          await drainDeferredBotRoundInFlight({
            appId: input.appId,
            dataDir: input.dataDir,
            chatId: b.chatId,
            topicKey: b.topicKey,
            peerKey: b.peerKey,
            store,
            isReady: input.isReady,
            replayMessageEvent: input.replayMessageEvent,
            now: nowFn(),
            ownerId: input.ownerId,
            isOwnerAlive: input.isOwnerAlive,
          });
        }
      }
    }
  }
  return { ready: true, claimed, replayed, failed };
}

export interface DeliverOutboundNotificationDeps {
  appId: string;
  store: BotRoundGuardStore;
  notification: PendingOutboundNotification;
  reply?: typeof replyMessage;
}

/**
 * Deliver a claimed confirm card or pause notice with a deterministic Feishu
 * idempotency UUID, marking `'sent'` on success and `'pending'` (retryable)
 * on failure without discarding held payloads.
 */
export async function deliverBotRoundOutboundNotification(
  deps: DeliverOutboundNotificationDeps,
): Promise<boolean> {
  const sendReply = deps.reply ?? replyMessage;
  const n = deps.notification;
  if (n.kind === 'confirm_card') {
    const cardJson = buildBotRoundConfirmCard({
      appId: deps.appId,
      chatId: n.chatId,
      topicKey: n.topicKey,
      peerKey: n.peerKey,
      peerName: n.peerName,
      nonce: n.nonce,
      completedRounds: n.completedRounds,
      budgetRounds: n.budgetRounds,
      continueStep: n.continueStep,
      heldCount: n.heldCount,
      locale: localeForBot(deps.appId),
    });
    const uuid = `bot-round-card:${deps.appId}:${n.nonce}`;
    try {
      const cardMsgId = await sendReply(deps.appId, n.targetMessageId, cardJson, 'interactive', n.replyInThread, uuid);
      if (cardMsgId) {
        deps.store.attachPendingCardMessageId(deps.appId, n.chatId, n.topicKey, n.peerKey, n.nonce, cardMsgId);
        return true;
      }
      deps.store.markPendingCardSendFailed(deps.appId, n.chatId, n.topicKey, n.peerKey, n.nonce);
      return false;
    } catch (err) {
      logger.warn(`[bot-round:${deps.appId}] confirm card send failed (kept pending for recovery): ${err}`);
      deps.store.markPendingCardSendFailed(deps.appId, n.chatId, n.topicKey, n.peerKey, n.nonce);
      return false;
    }
  }

  const notice = buildBotRoundPauseNoticeText({
    peerName: n.peerName,
    peerKey: n.peerKey,
    limit: n.limit,
    locale: localeForBot(deps.appId),
  });
  const uuid = `bot-round-pause:${deps.appId}:${n.chatId}:${n.topicKey}:${n.peerKey}:${n.pauseSeq}`;
  const fence = { pauseSeq: n.pauseSeq, ownerId: n.ownerId, token: n.pauseNoticeToken };
  try {
    const receiptId = await sendReply(deps.appId, n.targetMessageId, notice, 'text', n.replyInThread, uuid);
    if (typeof receiptId === 'string' && receiptId.trim().length > 0) {
      return deps.store.markPauseNoticeSent(deps.appId, n.chatId, n.topicKey, n.peerKey, fence);
    }
    deps.store.rollbackPauseNotice(deps.appId, n.chatId, n.topicKey, n.peerKey, fence);
    return false;
  } catch (err) {
    logger.warn(`[bot-round:${deps.appId}] pause notice send failed (kept pending for recovery): ${err}`);
    deps.store.rollbackPauseNotice(deps.appId, n.chatId, n.topicKey, n.peerKey, fence);
    return false;
  }
}

export interface DrainDeferredBotRoundInFlightInput {
  appId: string;
  dataDir: string;
  chatId: string;
  topicKey: string;
  peerKey: string;
  store?: BotRoundGuardStore;
  isReady: () => boolean;
  replayMessageEvent: (
    payload: unknown,
    meta: { larkAppId: string; messageId: string },
  ) => void | Promise<void>;
  reply?: typeof replyMessage;
  now?: number;
  ownerId?: string;
  isTurnActive?: (triggerMessageId: string) => boolean | BotRoundTurnLiveness;
  isOwnerAlive?: (ownerId: string, pid: number | null) => boolean;
}

/**
 * Promote and settle any burst-deferred in-flight messages or preserved
 * confirm-overflow rows on a bucket after an admitted turn completes, releases
 * without reply, or is reclaimed on startup.
 */
export async function drainDeferredBotRoundInFlight(
  input: DrainDeferredBotRoundInFlightInput,
): Promise<{ replayed: number; notificationsSent: number }> {
  let bot: ReturnType<typeof getBot>;
  try {
    bot = getBot(input.appId);
  } catch {
    return { replayed: 0, notificationsSent: 0 };
  }
  const store = input.store ?? getBotRoundGuardStore(input.dataDir);
  const policy = resolveGroupChatPolicy(bot.config, input.chatId).botRounds.effective;
  const promoted = store.promoteDeferredInFlight({
    appId: input.appId,
    chatId: input.chatId,
    topicKey: input.topicKey,
    peerKey: input.peerKey,
    policy,
    ownerId: input.ownerId,
    now: input.now,
    isTurnActive: input.isTurnActive,
    isOwnerAlive: input.isOwnerAlive,
  });

  if (promoted.kind === 'replay') {
    const rec = await recoverApprovedBotRoundHeldMessages({
      appId: input.appId,
      dataDir: input.dataDir,
      nonce: promoted.nonce,
      store,
      isReady: input.isReady,
      replayMessageEvent: input.replayMessageEvent,
      now: input.now,
      ownerId: input.ownerId,
      isOwnerAlive: input.isOwnerAlive,
    });
    return { replayed: rec.replayed, notificationsSent: 0 };
  }
  if (promoted.kind === 'confirm_card' || promoted.kind === 'pause_notice') {
    const ok = await deliverBotRoundOutboundNotification({
      appId: input.appId,
      store,
      notification: promoted,
      reply: input.reply,
    });
    return { replayed: 0, notificationsSent: ok ? 1 : 0 };
  }
  return { replayed: 0, notificationsSent: 0 };
}

export interface RecoverPendingBotRoundStateOnStartupInput {
  appId: string;
  dataDir: string;
  store?: BotRoundGuardStore;
  isReady: () => boolean;
  replayMessageEvent: (
    payload: unknown,
    meta: { larkAppId: string; messageId: string },
  ) => void | Promise<void>;
  reply?: typeof replyMessage;
  now?: number;
  ownerId?: string;
  isTurnActive?: (triggerMessageId: string) => boolean | BotRoundTurnLiveness;
  isOwnerAlive?: (ownerId: string, pid: number | null) => boolean;
}

export interface RecoverPendingBotRoundStateOnStartupResult {
  ready: boolean;
  replayed: number;
  failed: number;
  notificationsSent: number;
}

/**
 * Full daemon startup recovery for bot-round-guard (safe for BOTH durable-primary
 * and standalone modes):
 *  0. Reconciles any authorized co-hosted pair human resets recorded while this
 *     bot was offline (strictly scoped to exact participating pair/chat/topic).
 *  1. Releases ONLY orphaned `in_flight` turns whose prior owner is provably
 *     dead and whose worker turn did not survive/reattach.
 *  2. Resends any pending or crash-orphaned confirm cards and pause notices
 *     (preserving unapproved cards after `confirm -> unlimited` switches).
 *  3. Leases ONE row at a time, re-verifies, replays, and ACKs all `approved = 1`
 *     local + peer held messages.
 *  4. Drains remaining deferred burst & confirm-overflow buckets in FIFO order.
 */
export async function recoverPendingBotRoundStateOnStartup(
  input: RecoverPendingBotRoundStateOnStartupInput,
): Promise<RecoverPendingBotRoundStateOnStartupResult> {
  if (!input.isReady()) {
    return { ready: false, replayed: 0, failed: 0, notificationsSent: 0 };
  }
  const store = input.store ?? getBotRoundGuardStore(input.dataDir);
  let notificationsSent = 0;
  let replayed = 0;

  const checkPairReset = (reset: PairHumanResetRecord) => isBotRoundHumanAuthorizedOnReceiver({
    appId: reset.targetAppId,
    chatId: reset.chatId,
    humanUnionId: reset.humanUnionId,
    dataDir: input.dataDir,
  });

  // 0) Reconcile authorized co-hosted pair human resets before sending cards or replaying!
  store.reconcileAuthorizedPairResets({
    appId: input.appId,
    isPairResetAuthorized: checkPairReset,
    now: input.now,
  });

  // 1) Release ONLY provably dead-boot in-flight turns (adopting surviving restored turns).
  const deferredBuckets = store.releaseOrphanedInFlightTurns({
    appId: input.appId,
    ownerId: input.ownerId,
    now: input.now,
    isTurnActive: input.isTurnActive,
    isOwnerAlive: input.isOwnerAlive,
  });

  // 2) Recover any pending/crash-orphaned confirm cards and pause notices.
  const pendingOutbound = store.claimPendingOutboundNotifications({
    appId: input.appId,
    ownerId: input.ownerId,
    now: input.now,
    isOwnerAlive: input.isOwnerAlive,
    getPolicyMode: chatId => {
      try {
        return resolveGroupChatPolicy(getBot(input.appId).config, chatId).botRounds.effective.mode;
      } catch {
        return undefined;
      }
    },
    getPolicyMaxRounds: chatId => {
      try {
        return resolveGroupChatPolicy(getBot(input.appId).config, chatId).botRounds.effective.maxRounds;
      } catch {
        return undefined;
      }
    },
  });
  for (const notification of pendingOutbound) {
    const ok = await deliverBotRoundOutboundNotification({
      appId: input.appId,
      store,
      notification,
      reply: input.reply,
    });
    if (ok) notificationsSent += 1;
  }

  // 3) Recover all already-approved held messages (both local and co-hosted peer)
  // BEFORE draining remaining deferred in-flight rows so FIFO order is preserved.
  const rec = await recoverApprovedBotRoundHeldMessages({
    appId: input.appId,
    dataDir: input.dataDir,
    store,
    isReady: input.isReady,
    replayMessageEvent: input.replayMessageEvent,
    now: input.now,
    ownerId: input.ownerId,
    isOwnerAlive: input.isOwnerAlive,
    isPairResetAuthorized: checkPairReset,
  });
  replayed += rec.replayed;

  // 4) Drain any remaining deferred burst & confirm-overflow buckets.
  for (const b of deferredBuckets) {
    const drained = await drainDeferredBotRoundInFlight({
      appId: input.appId,
      dataDir: input.dataDir,
      chatId: b.chatId,
      topicKey: b.topicKey,
      peerKey: b.peerKey,
      store,
      isReady: input.isReady,
      replayMessageEvent: input.replayMessageEvent,
      reply: input.reply,
      now: input.now,
      ownerId: input.ownerId,
      isTurnActive: input.isTurnActive,
      isOwnerAlive: input.isOwnerAlive,
    });
    replayed += drained.replayed;
    notificationsSent += drained.notificationsSent;
  }

  return {
    ready: true,
    replayed,
    failed: rec.failed,
    notificationsSent,
  };
}
