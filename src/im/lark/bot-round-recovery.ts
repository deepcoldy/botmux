/**
 * Live receiver-side re-verification, non-destructive lease/ACK replay,
 * in-flight burst draining, and outbound confirm-card / pause-notice crash
 * recovery for unattended bot-to-bot round governance.
 *
 * Shared across BOTH `durable-primary` (via `resumeBotRoundMessage` ->
 * `enqueuePrimary` with deterministic event IDs) and single-process standalone
 * mode (awaiting `processMessageEvent` before ACKing the SQLite outbox row).
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { getBot } from '../../bot-registry.js';
import { isBotEntryDisabled } from '../../core/bot-entry-disabled.js';
import { resolveGroupChatPolicy } from '../../core/group-chat-policy.js';
import {
  BOT_ROUND_CLAIM_LEASE_MS,
  BOT_ROUND_GUARD_DB_FILENAME,
  collectBotRoundActiveTurnIds,
  getBotRoundGuardStore,
  invalidateBotRoundGuardStore,
  normalizeBotRoundReplayOutcome,
  type ApprovedHeldMessageDecision,
  type ApprovedHeldMessageMeta,
  type BotRoundGuardStore,
  type BotRoundReplayOutcome,
  type BotRoundSessionProbeTarget,
  type BotRoundTurnLiveness,
  type PairHumanResetRecord,
} from '../../services/bot-round-guard.js';
import { getSessionGroup } from '../../services/session-groups-store.js';
import { logger } from '../../utils/logger.js';
import type { replyMessage } from './client.js';
import {
  BOT_ROUND_ONLINE_RETRY_BASE_DELAY_MS,
  BOT_ROUND_ONLINE_RETRY_MAX_ATTEMPTS,
  BOT_ROUND_ONLINE_RETRY_MAX_DELAY_MS,
  computeBotRoundOnlineRetryDelayMs,
  deliverBotRoundOutboundNotification,
  getBotRoundOnlineRetryPendingCountForTest,
  registerBotRoundOnlineRecoveryTarget,
  registerBotRoundStandaloneRuntime,
  scheduleBotRoundOnlineRecovery,
  setBotRoundFullRecoveryFactory,
  stopAllBotRoundOnlineRecovery,
  stopBotRoundOnlineRecovery,
  unregisterBotRoundOnlineRecoveryTarget,
  type BotRoundOnlineRecoveryTickResult,
  type DeliverOutboundNotificationDeps,
} from './bot-round-retry-scheduler.js';
import { evaluateBotTalk, isBotRoundHumanAuthorizedOnReceiver } from './event-dispatcher.js';

export {
  BOT_ROUND_ONLINE_RETRY_BASE_DELAY_MS,
  BOT_ROUND_ONLINE_RETRY_MAX_ATTEMPTS,
  BOT_ROUND_ONLINE_RETRY_MAX_DELAY_MS,
  collectBotRoundActiveTurnIds,
  computeBotRoundOnlineRetryDelayMs,
  deliverBotRoundOutboundNotification,
  getBotRoundOnlineRetryPendingCountForTest,
  isBotRoundHumanAuthorizedOnReceiver,
  registerBotRoundOnlineRecoveryTarget,
  registerBotRoundStandaloneRuntime,
  scheduleBotRoundOnlineRecovery,
  stopAllBotRoundOnlineRecovery,
  stopBotRoundOnlineRecovery,
  unregisterBotRoundOnlineRecoveryTarget,
  type BotRoundOnlineRecoveryTickResult,
  type BotRoundSessionProbeTarget,
  type DeliverOutboundNotificationDeps,
};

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
   * Deliver one approved held message durably and return an explicit admission
   * outcome (`admitted` / `invalidated` / `retry`).
   * Rows are leased ONE at a time with active delivery fencing and heartbeat
   * lease renewal; ACK (`DELETE`) runs ONLY for confirmed `admitted` or
   * deterministic `invalidated` results (unknown / `void` / `retry` / thrown
   * failures ALWAYS release the claim and retain the row for retry!).
   */
  replayMessageEvent: (
    payload: unknown,
    meta: { larkAppId: string; messageId: string },
  ) => BotRoundReplayOutcome | void | Promise<BotRoundReplayOutcome | void>;
  reply?: typeof replyMessage;
  now?: number | (() => number);
  ownerId?: string;
  leaseMs?: number;
  isTurnActive?: (triggerMessageId: string) => boolean | BotRoundTurnLiveness;
  isOwnerAlive?: (ownerId: string, pid: number | null) => boolean;
  isPairResetAuthorized?: (reset: PairHumanResetRecord) => boolean;
  /** Optional hook notified when an approved held row is durably admitted (e.g. `enqueued_primary`). */
  onAdmitted?: (meta: ApprovedHeldMessageMeta, outcome: BotRoundReplayOutcome) => void;
  /** Internal flag set by the online retry scheduler to avoid resetting its backoff counter. */
  suppressOnlineRetrySchedule?: boolean;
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
  const settledBuckets = new Map<string, { chatId: string; topicKey: string; peerKey: string; enqueuedPrimary: boolean }>();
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

    const recordSettledBucket = (enqueuedPrimary = false) => {
      const key = `${item.meta.chatId}\0${item.meta.topicKey}\0${item.meta.peerKey}`;
      const prev = settledBuckets.get(key);
      settledBuckets.set(key, {
        chatId: item.meta.chatId,
        topicKey: item.meta.topicKey,
        peerKey: item.meta.peerKey,
        enqueuedPrimary: Boolean(prev?.enqueuedPrimary || enqueuedPrimary),
      });
    };

    try {
      const staleBeforeCallback = store.isHeldMessageInvalidatedByHumanReset({
        appId: input.appId,
        messageId: item.messageId,
        chatId: item.meta.chatId,
        isPairResetAuthorized: checkPairReset,
        now: nowFn(),
      });
      if (staleBeforeCallback) {
        store.ackApprovedHeldMessage(input.appId, item.nonce, item.messageId, item.claimToken);
        recordSettledBucket();
        continue;
      }
      const rawOutcome = await input.replayMessageEvent(item.payload, {
        larkAppId: input.appId,
        messageId: item.messageId,
      });
      const outcome = normalizeBotRoundReplayOutcome(rawOutcome);
      let staleAfterCallback = false;
      try {
        staleAfterCallback = store.isHeldMessageInvalidatedByHumanReset({
          appId: input.appId,
          messageId: item.messageId,
          chatId: item.meta.chatId,
          isPairResetAuthorized: checkPairReset,
          now: nowFn(),
        });
      } catch (postCheckErr) {
        if (outcome.kind !== 'admitted') throw postCheckErr;
        logger.warn(`[bot-round:${input.appId}] post-admit stale check failed: ${postCheckErr}`);
      }

      if (outcome.kind === 'admitted') {
        const acked = store.ackApprovedHeldMessage(input.appId, item.nonce, item.messageId, item.claimToken);
        recordSettledBucket(outcome.reason === 'enqueued_primary' && !staleAfterCallback);
        if (acked && !staleAfterCallback) {
          replayed += 1;
          input.onAdmitted?.(item.meta, outcome);
        }
      } else if (outcome.kind === 'invalidated' || staleAfterCallback) {
        store.ackApprovedHeldMessage(input.appId, item.nonce, item.messageId, item.claimToken);
        recordSettledBucket();
        logger.info(
          `[bot-round:${input.appId}] discarded invalidated approved held msg=${item.messageId.substring(0, 12)} `
          + `(reason=${staleAfterCallback ? 'human_reset' : outcome.reason})`,
        );
      } else {
        store.releaseApprovedHeldMessageClaim(input.appId, item.nonce, item.messageId, item.claimToken);
        failed += 1;
        logger.warn(
          `[bot-round:${input.appId}] approved held message replay not admitted `
          + `(reason=${outcome.reason}; retained for retry)`,
        );
      }
    } catch (err) {
      try {
        store.releaseApprovedHeldMessageClaim(input.appId, item.nonce, item.messageId, item.claimToken);
      } catch { /* retain durable row if store momentarily unavailable */ }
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

  // If unapproved `confirm_overflow` rows remain on any bucket we just settled
  // (under EITHER `confirm` or `unlimited` mode!), run `drainDeferredBotRoundInFlight`:
  // while any approved row or in-flight turn is still active it safely stays
  // `still_waiting`, and once idle (including under remaining budget or after an
  // approved row was invalidated/dropped) it immediately surfaces the follow-up
  // confirm card without requiring new traffic or a daemon restart.
  if (settledBuckets.size > 0) {
    let botCfg: ReturnType<typeof getBot>['config'] | undefined;
    try {
      botCfg = getBot(input.appId).config;
    } catch { /* standalone unit test without bot registry */ }
    if (botCfg) {
      for (const b of settledBuckets.values()) {
        const mode = resolveGroupChatPolicy(botCfg, b.chatId).botRounds.effective.mode;
        if (b.enqueuedPrimary && mode !== 'unlimited') continue;
        const rootIdForTopic = b.topicKey === `chat:${b.chatId}` ? undefined : b.topicKey;
        if (store.countConfirmOverflowMessages(input.appId, b.chatId, rootIdForTopic, b.peerKey) > 0) {
          await drainDeferredBotRoundInFlight({
            appId: input.appId,
            dataDir: input.dataDir,
            chatId: b.chatId,
            topicKey: b.topicKey,
            peerKey: b.peerKey,
            store,
            isReady: input.isReady,
            replayMessageEvent: input.replayMessageEvent,
            reply: input.reply,
            now: nowFn(),
            ownerId: input.ownerId,
            isTurnActive: input.isTurnActive,
            isOwnerAlive: input.isOwnerAlive,
            suppressOnlineRetrySchedule: input.suppressOnlineRetrySchedule,
          });
        }
      }
    }
  }

  if (failed > 0 && !input.suppressOnlineRetrySchedule) {
    scheduleBotRoundOnlineRecovery({
      appId: input.appId,
      dataDir: input.dataDir,
      isReady: input.isReady,
      ownerId: input.ownerId,
      reply: input.reply,
      now: input.now,
      isOwnerAlive: input.isOwnerAlive,
      isTurnActive: input.isTurnActive,
      isPairResetAuthorized: checkPairReset,
      runTick: opts => runOnlineBotRoundRecoveryPass({
        appId: opts.appId,
        dataDir: opts.dataDir,
        isReady: input.isReady,
        replayMessageEvent: input.replayMessageEvent,
        reply: opts.reply ?? input.reply,
        now: opts.now,
        ownerId: opts.ownerId ?? input.ownerId,
        isTurnActive: opts.isTurnActive ?? input.isTurnActive,
        isOwnerAlive: opts.isOwnerAlive ?? input.isOwnerAlive,
        isPairResetAuthorized: opts.isPairResetAuthorized ?? checkPairReset,
      }),
    });
  }
  return { ready: true, claimed, replayed, failed };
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
  ) => BotRoundReplayOutcome | void | Promise<BotRoundReplayOutcome | void>;
  reply?: typeof replyMessage;
  now?: number;
  ownerId?: string;
  isTurnActive?: (triggerMessageId: string) => boolean | BotRoundTurnLiveness;
  isOwnerAlive?: (ownerId: string, pid: number | null) => boolean;
  suppressOnlineRetrySchedule?: boolean;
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
      reply: input.reply,
      now: input.now,
      ownerId: input.ownerId,
      isTurnActive: input.isTurnActive,
      isOwnerAlive: input.isOwnerAlive,
      suppressOnlineRetrySchedule: input.suppressOnlineRetrySchedule,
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
    if (!ok && !input.suppressOnlineRetrySchedule) {
      scheduleBotRoundOnlineRecovery({
        appId: input.appId,
        dataDir: input.dataDir,
        isReady: input.isReady,
        ownerId: input.ownerId,
        reply: input.reply,
        now: input.now,
        isOwnerAlive: input.isOwnerAlive,
        isTurnActive: input.isTurnActive,
        runTick: opts => runOnlineBotRoundRecoveryPass({
          appId: opts.appId,
          dataDir: opts.dataDir,
          isReady: input.isReady,
          replayMessageEvent: input.replayMessageEvent,
          reply: opts.reply ?? input.reply,
          now: opts.now,
          ownerId: opts.ownerId ?? input.ownerId,
          isTurnActive: opts.isTurnActive ?? input.isTurnActive,
          isOwnerAlive: opts.isOwnerAlive ?? input.isOwnerAlive,
          isPairResetAuthorized: opts.isPairResetAuthorized,
        }),
      });
    }
    return { replayed: 0, notificationsSent: ok ? 1 : 0 };
  }
  return { replayed: 0, notificationsSent: 0 };
}

export interface RunOnlineBotRoundRecoveryPassInput {
  appId: string;
  dataDir: string;
  store?: BotRoundGuardStore;
  isReady: () => boolean;
  replayMessageEvent: (
    payload: unknown,
    meta: { larkAppId: string; messageId: string },
  ) => BotRoundReplayOutcome | void | Promise<BotRoundReplayOutcome | void>;
  reply?: typeof replyMessage;
  now?: number;
  ownerId?: string;
  isTurnActive?: (triggerMessageId: string) => boolean | BotRoundTurnLiveness;
  isOwnerAlive?: (ownerId: string, pid: number | null) => boolean;
  isPairResetAuthorized?: (reset: PairHumanResetRecord) => boolean;
}

/**
 * Single non-destructive online recovery pass invoked by the bounded backoff
 * scheduler (without touching live in-flight turns): reconciles authorized
 * pair resets, retries pending confirm cards / pause notices, retries
 * unreleased approved rows, and drains idle deferred/confirm-overflow buckets.
 */
export async function runOnlineBotRoundRecoveryPass(
  input: RunOnlineBotRoundRecoveryPassInput,
): Promise<BotRoundOnlineRecoveryTickResult> {
  if (!input.isReady()) {
    return { anyFailed: true, pendingRemaining: true, replayed: 0, failed: 1, notificationsSent: 0 };
  }
  if (!input.store && !existsSync(join(input.dataDir, BOT_ROUND_GUARD_DB_FILENAME))) {
    return { anyFailed: false, pendingRemaining: false, replayed: 0, failed: 0, notificationsSent: 0 };
  }
  let store: BotRoundGuardStore;
  try {
    store = input.store ?? getBotRoundGuardStore(input.dataDir);
  } catch (err) {
    logger.warn(`[bot-round:${input.appId}] online recovery store open failed: ${err}`);
    invalidateBotRoundGuardStore(input.dataDir);
    return { anyFailed: true, pendingRemaining: true, replayed: 0, failed: 1, notificationsSent: 0 };
  }

  const checkPairReset = input.isPairResetAuthorized
    ?? (reset => isBotRoundHumanAuthorizedOnReceiver({
      appId: reset.targetAppId,
      chatId: reset.chatId,
      humanUnionId: reset.humanUnionId,
      dataDir: input.dataDir,
    }));

  try {
    store.reconcileAuthorizedPairResets({
      appId: input.appId,
      isPairResetAuthorized: checkPairReset,
      now: input.now,
    });

    let notificationsSent = 0;
    let notificationsFailed = 0;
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
      else notificationsFailed += 1;
    }

    const enqueuedPrimaryBuckets = new Set<string>();
    const rec = await recoverApprovedBotRoundHeldMessages({
      appId: input.appId,
      dataDir: input.dataDir,
      store,
      isReady: input.isReady,
      replayMessageEvent: input.replayMessageEvent,
      reply: input.reply,
      now: input.now,
      ownerId: input.ownerId,
      isTurnActive: input.isTurnActive,
      isOwnerAlive: input.isOwnerAlive,
      isPairResetAuthorized: checkPairReset,
      onAdmitted: (meta, outcome) => {
        if (outcome.reason === 'enqueued_primary') {
          enqueuedPrimaryBuckets.add(`${meta.chatId}\0${meta.topicKey}\0${meta.peerKey}`);
        }
      },
      suppressOnlineRetrySchedule: true,
    });

    let replayed = rec.replayed;
    let botCfgForPass: ReturnType<typeof getBot>['config'] | undefined;
    try {
      botCfgForPass = getBot(input.appId).config;
    } catch { /* standalone unit test without bot registry */ }
    const buckets = store.listDeferredAndOverflowBuckets(input.appId);
    for (const b of buckets) {
      const bKey = `${b.chatId}\0${b.topicKey}\0${b.peerKey}`;
      if (enqueuedPrimaryBuckets.has(bKey)) {
        const mode = botCfgForPass ? resolveGroupChatPolicy(botCfgForPass, b.chatId).botRounds.effective.mode : 'confirm';
        if (mode !== 'unlimited') continue;
      }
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
        suppressOnlineRetrySchedule: true,
      });
      replayed += drained.replayed;
      notificationsSent += drained.notificationsSent;
    }

    const totalFailed = rec.failed + notificationsFailed;
    const pendingRemaining = store.hasRetryablePendingWork(input.appId);
    return {
      anyFailed: totalFailed > 0,
      pendingRemaining,
      replayed,
      failed: totalFailed,
      notificationsSent,
    };
  } catch (err) {
    logger.warn(`[bot-round:${input.appId}] online recovery pass failed: ${err}`);
    invalidateBotRoundGuardStore(input.dataDir);
    return { anyFailed: true, pendingRemaining: true, replayed: 0, failed: 1, notificationsSent: 0 };
  }
}

setBotRoundFullRecoveryFactory(reg => opts => runOnlineBotRoundRecoveryPass({
  appId: opts.appId,
  dataDir: opts.dataDir,
  isReady: reg.isReady,
  replayMessageEvent: reg.replayMessageEvent,
  reply: opts.reply ?? reg.reply,
  now: opts.now,
  ownerId: opts.ownerId ?? reg.ownerId,
  isTurnActive: opts.isTurnActive ?? reg.isTurnActive,
  isOwnerAlive: opts.isOwnerAlive ?? reg.isOwnerAlive,
  isPairResetAuthorized: opts.isPairResetAuthorized ?? reg.isPairResetAuthorized,
}));

export interface RecoverPendingBotRoundStateOnStartupInput {
  appId: string;
  dataDir: string;
  store?: BotRoundGuardStore;
  isReady: () => boolean;
  replayMessageEvent: (
    payload: unknown,
    meta: { larkAppId: string; messageId: string },
  ) => BotRoundReplayOutcome | void | Promise<BotRoundReplayOutcome | void>;
  reply?: typeof replyMessage;
  now?: number;
  ownerId?: string;
  isTurnActive?: (triggerMessageId: string) => boolean | BotRoundTurnLiveness;
  isOwnerAlive?: (ownerId: string, pid: number | null) => boolean;
  suppressOnlineRetrySchedule?: boolean;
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
  let notificationsFailed = 0;
  for (const notification of pendingOutbound) {
    const ok = await deliverBotRoundOutboundNotification({
      appId: input.appId,
      store,
      notification,
      reply: input.reply,
    });
    if (ok) notificationsSent += 1;
    else notificationsFailed += 1;
  }

  // 3) Recover all already-approved held messages (both local and co-hosted peer)
  // BEFORE draining remaining deferred in-flight rows so FIFO order is preserved.
  const rec = await recoverApprovedBotRoundHeldMessages({
    appId: input.appId,
    dataDir: input.dataDir,
    store,
    isReady: input.isReady,
    replayMessageEvent: input.replayMessageEvent,
    reply: input.reply,
    now: input.now,
    ownerId: input.ownerId,
    isTurnActive: input.isTurnActive,
    isOwnerAlive: input.isOwnerAlive,
    isPairResetAuthorized: checkPairReset,
    suppressOnlineRetrySchedule: true,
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
      suppressOnlineRetrySchedule: true,
    });
    replayed += drained.replayed;
    notificationsSent += drained.notificationsSent;
  }

  if ((rec.failed > 0 || notificationsFailed > 0 || store.hasRetryablePendingWork(input.appId)) && !input.suppressOnlineRetrySchedule) {
    scheduleBotRoundOnlineRecovery({
      appId: input.appId,
      dataDir: input.dataDir,
      isReady: input.isReady,
      ownerId: input.ownerId,
      reply: input.reply,
      now: input.now,
      isOwnerAlive: input.isOwnerAlive,
      isTurnActive: input.isTurnActive,
      isPairResetAuthorized: checkPairReset,
      runTick: opts => runOnlineBotRoundRecoveryPass({
        appId: opts.appId,
        dataDir: opts.dataDir,
        isReady: input.isReady,
        replayMessageEvent: input.replayMessageEvent,
        reply: opts.reply ?? input.reply,
        now: opts.now,
        ownerId: opts.ownerId ?? input.ownerId,
        isTurnActive: opts.isTurnActive ?? input.isTurnActive,
        isOwnerAlive: opts.isOwnerAlive ?? input.isOwnerAlive,
        isPairResetAuthorized: opts.isPairResetAuthorized ?? checkPairReset,
      }),
    });
  }

  return {
    ready: true,
    replayed,
    failed: rec.failed,
    notificationsSent,
  };
}
