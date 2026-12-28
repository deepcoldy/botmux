/**
 * Interactive Feishu confirmation card & callback handler for unattended
 * bot-to-bot round governance (`botRounds.mode === 'confirm' | 'pause'`).
 *
 * Security & durability invariants:
 *  - Never `<at>`-mentions any bot in the card body (prevents self-poking).
 *  - Only authorized humans (bot admin OR a non-blocked human with valid
 *    `canTalk` in the chat) may operate buttons; unauthorized/blocked users
 *    and bot identities are rejected with a toast and zero state mutation.
 *  - Strict binding of `(app_id, chat_id, topic_key, peer_key, nonce,
 *    card_message_id)` + 24h TTL prevents forgery, cross-chat replay, stale
 *    re-submission, and duplicate clicks.
 *  - Approved local AND co-hosted peer held messages stay durably in SQLite
 *    (`approved = 1`) and are leased before delivery and ACKed ONLY after
 *    durable delivery/acceptance succeeds — failures or mid-flight crashes
 *    release the lease so recovery replays them without loss or duplicates.
 *  - Stopping or hitting the limit NEVER revokes talk authorization; it only
 *    gates unattended automatic rounds in the current topic until a trusted
 *    human speaks or approves continuation.
 */
import type { BotRoundMode } from '../../core/group-chat-policy.js';
import { localeForBot, t, type Locale } from '../../i18n/index.js';
import {
  BOT_ROUND_CLAIM_LEASE_MS,
  BOT_ROUND_MAX_HELD_MESSAGES,
  BOT_ROUND_MAX_HELD_PAYLOAD_BYTES,
  getBotRoundGuardStore,
  normalizeBotRoundReplayOutcome,
  type ApprovedHeldMessageDecision,
  type ApprovedHeldMessageMeta,
  type BotRoundConfirmAction,
  type BotRoundGuardStore,
  type BotRoundReplayOutcome,
  type CoHostedPeerPolicy,
  type PairHumanResetRecord,
} from '../../services/bot-round-guard.js';
import { cardHeaderTemplateFirst, larkMdDiv, wideCard } from './card-primitives.js';

export const BOT_ROUND_CONTINUE_ACTION = 'bot_round_continue';
export const BOT_ROUND_EXEMPT_ACTION = 'bot_round_exempt';
export const BOT_ROUND_STOP_ACTION = 'bot_round_stop';

export function isBotRoundConfirmAction(action: unknown): action is
  | typeof BOT_ROUND_CONTINUE_ACTION
  | typeof BOT_ROUND_EXEMPT_ACTION
  | typeof BOT_ROUND_STOP_ACTION {
  return action === BOT_ROUND_CONTINUE_ACTION
    || action === BOT_ROUND_EXEMPT_ACTION
    || action === BOT_ROUND_STOP_ACTION;
}

function escapeMd(raw: string): string {
  return raw.replace(/[\\`*_{}[\]()#+\-.!|<>]/g, '\\$&');
}

export interface BotRoundConfirmCardInput {
  appId: string;
  chatId: string;
  topicKey: string;
  peerKey: string;
  peerName?: string;
  nonce: string;
  completedRounds: number;
  budgetRounds: number;
  continueStep: number;
  heldCount: number;
  locale?: Locale;
}

export function buildBotRoundConfirmCard(input: BotRoundConfirmCardInput): string {
  const loc = input.locale;
  const peerLabel = escapeMd((input.peerName ?? '').trim() || input.peerKey.slice(0, 14));
  const baseValue = {
    app_id: input.appId,
    chat_id: input.chatId,
    topic_key: input.topicKey,
    peer_key: input.peerKey,
    nonce: input.nonce,
  };
  const body = t('card.bot_round.body', {
    peer: peerLabel,
    completed: input.completedRounds,
    budget: input.budgetRounds,
    held: input.heldCount,
  }, loc);
  const note = t('card.bot_round.note', undefined, loc);

  const card = wideCard({
    header: cardHeaderTemplateFirst('orange', t('card.bot_round.title', undefined, loc)),
    elements: [
      larkMdDiv(body),
      {
        tag: 'action',
        actions: [
          {
            tag: 'button',
            type: 'primary',
            text: { tag: 'plain_text', content: t('card.bot_round.btn_continue', { step: input.continueStep }, loc) },
            value: { action: BOT_ROUND_CONTINUE_ACTION, ...baseValue },
          },
          {
            tag: 'button',
            type: 'default',
            text: { tag: 'plain_text', content: t('card.bot_round.btn_exempt', undefined, loc) },
            value: { action: BOT_ROUND_EXEMPT_ACTION, ...baseValue },
          },
          {
            tag: 'button',
            type: 'danger',
            text: { tag: 'plain_text', content: t('card.bot_round.btn_stop', undefined, loc) },
            value: { action: BOT_ROUND_STOP_ACTION, ...baseValue },
          },
        ],
      },
      {
        tag: 'note',
        elements: [{ tag: 'lark_md', content: note }],
      },
    ],
  });
  return JSON.stringify(card);
}

export function buildBotRoundResultCard(input: {
  action: BotRoundConfirmAction;
  completedRounds: number;
  newBudget?: number;
  continueStep?: number;
  peerName?: string;
  /** Number of local approved held messages that could not complete immediate delivery and remain persisted for recovery. */
  localDeferredCount?: number;
  /** Number of co-hosted peer bots with approved held messages that were offline/not ready or deferred for recovery. */
  peerDeferredCount?: number;
  locale?: Locale;
}): Record<string, unknown> {
  const loc = input.locale;
  const peerLabel = escapeMd((input.peerName ?? '').trim() || '');
  const localDeferred = (input.localDeferredCount ?? 0) > 0;
  const peerDeferred = (input.peerDeferredCount ?? 0) > 0;
  let content: string;
  let template: 'green' | 'orange' | 'grey' = localDeferred ? 'orange' : 'green';

  if (input.action === 'continue') {
    const key = localDeferred
      ? 'card.bot_round.result_continue_local_deferred'
      : peerDeferred
        ? 'card.bot_round.result_continue_peer_offline'
        : 'card.bot_round.result_continue';
    content = t(
      key,
      {
        peer: peerLabel,
        step: input.continueStep ?? 10,
        budget: input.newBudget ?? (input.completedRounds + (input.continueStep ?? 10)),
      },
      loc,
    );
  } else if (input.action === 'exempt') {
    const key = localDeferred
      ? 'card.bot_round.result_exempt_local_deferred'
      : peerDeferred
        ? 'card.bot_round.result_exempt_peer_offline'
        : 'card.bot_round.result_exempt';
    content = t(key, { peer: peerLabel }, loc);
  } else {
    template = 'grey';
    content = t('card.bot_round.result_stop', { peer: peerLabel }, loc);
  }

  return wideCard({
    header: cardHeaderTemplateFirst(template, t('card.bot_round.title', undefined, loc)),
    elements: [
      larkMdDiv(content),
      {
        tag: 'note',
        elements: [{ tag: 'lark_md', content: t('card.bot_round.result_note', undefined, loc) }],
      },
    ],
  });
}

export function buildBotRoundPauseNoticeText(input: {
  peerName?: string;
  peerKey: string;
  limit: number;
  locale?: Locale;
}): string {
  const peer = (input.peerName ?? '').trim() || input.peerKey.slice(0, 14);
  return t('bot_round.paused_notice', { peer, limit: input.limit }, input.locale);
}

export type BotRoundStandaloneRejectReason =
  | 'bot_round_confirm_queue_full'
  | 'bot_round_in_flight_queue_full'
  | 'bot_round_payload_too_large';

/**
 * Build a plain, mention-free, content-free in-topic rejection notice for
 * standalone mode when a trigger could not be persisted (`queue_full` on
 * confirm/in-flight queues or `payload_too_large` > 64 KiB).
 *
 * Security & non-recursion guarantees:
 *  - Never embeds any message content, snippet, or raw user/bot text.
 *  - Never contains `<at>` tags or `@` mentions so it cannot trigger any bot.
 */
export function buildBotRoundRejectedNoticeText(input: {
  reason: BotRoundStandaloneRejectReason;
  maxHeld?: number;
  maxPayloadKiB?: number;
  locale?: Locale;
}): string {
  const max = input.maxHeld ?? BOT_ROUND_MAX_HELD_MESSAGES;
  const maxKiB = input.maxPayloadKiB ?? Math.floor(BOT_ROUND_MAX_HELD_PAYLOAD_BYTES / 1024);
  if (input.reason === 'bot_round_payload_too_large') {
    return t('bot_round.rejected_payload_too_large', { maxKiB }, input.locale);
  }
  if (input.reason === 'bot_round_in_flight_queue_full') {
    return t('bot_round.rejected_in_flight_queue_full', { max }, input.locale);
  }
  return t('bot_round.rejected_confirm_queue_full', { max }, input.locale);
}

export type PeerReplayNotifyOutcome = 'replayed' | 'deferred_offline';

export interface BotRoundCardActionDeps {
  dataDir: string;
  store?: BotRoundGuardStore;
  isAuthorizedHuman(input: {
    larkAppId: string;
    chatId: string;
    operatorOpenId: string;
    operatorUnionId?: string;
  }): boolean;
  /** Optional list of other co-hosted bots in this chat where this human is also authorized. */
  listAuthorizedCoHostedPeers?(input: {
    excludeAppId: string;
    chatId: string;
    operatorOpenId: string;
    operatorUnionId?: string;
  }): CoHostedPeerPolicy[];
  /** Optional live policy mode lookup; rejects stale cards when mode is no longer `'confirm'`. */
  getCurrentPolicyMode?(larkAppId: string, chatId: string): BotRoundMode | undefined;
  /** Optional live configured `maxRounds` lookup so Continue binds its window to the current configured limit. */
  getCurrentPolicyMaxRounds?(larkAppId: string, chatId: string): number | undefined;
  /** Optional live row validator for local approved rows before leasing. */
  validateLocalReplayRow?(meta: ApprovedHeldMessageMeta): ApprovedHeldMessageDecision;
  /** Optional receiver-side live authorization check for scoped co-hosted pair human resets. */
  isPairResetAuthorized?(reset: PairHumanResetRecord): boolean;
  /** Optional deterministic owner liveness check for tests. */
  isOwnerAlive?(ownerId: string, pid: number | null): boolean;
  /** Optional hook when excess unapproved overflow remains so a follow-up confirm card can be emitted once idle. */
  onLocalOverflowNeedsCard?(input: { appId: string; chatId: string; topicKey: string; peerKey: string }): void | Promise<void>;
  /** Optional hook when local approved replay fails transiently so bounded online backoff retry is scheduled. */
  onLocalReplayRetryNeeded?(): void;
  /** Optional cross-daemon trigger to wake a co-hosted peer bot to lease & replay its approved held rows. */
  notifyPeerReplay?(peerAppId: string, nonce: string): PeerReplayNotifyOutcome | void | Promise<PeerReplayNotifyOutcome | void>;
  /**
   * Deliver one approved held message durably.
   * For `handleBotRoundConfirmCardActionAsync`, returning an explicit
   * `BotRoundReplayOutcome` (`admitted` / `invalidated` / `retry`) controls
   * SQLite ACK (`DELETE`) fail-closed: unknown (`void`), `retry`, or thrown
   * failures release the lease so the row survives for retry / restart recovery.
   */
  replayHeldMessage?(
    payload: unknown,
    larkAppId: string,
    meta?: { messageId: string },
  ): BotRoundReplayOutcome | void | Promise<BotRoundReplayOutcome | void>;
  localeForBot?: (larkAppId: string) => Locale;
  now?: () => number;
  ownerId?: string;
}

export interface BotRoundCardActionData {
  operator?: { open_id?: string; union_id?: string };
  action?: { value?: Record<string, unknown> };
  context?: { open_chat_id?: string; open_message_id?: string };
  open_message_id?: string;
}

function mapActionToGuardOp(action: string): BotRoundConfirmAction | null {
  if (action === BOT_ROUND_CONTINUE_ACTION) return 'continue';
  if (action === BOT_ROUND_EXEMPT_ACTION) return 'exempt';
  if (action === BOT_ROUND_STOP_ACTION) return 'stop';
  return null;
}

function settleBotRoundCardCore(
  data: BotRoundCardActionData,
  larkAppId: string,
  deps: BotRoundCardActionDeps,
):
  | { kind: 'immediate'; response: any }
  | {
      kind: 'settled';
      loc: Locale;
      store: BotRoundGuardStore;
      chatId: string;
      topicKey: string;
      peerKey: string;
      currentPolicyMode?: BotRoundMode;
      result: Extract<ReturnType<BotRoundGuardStore['resolveConfirmAction']>, { ok: true }>;
    } {
  const value = data.action?.value;
  const rawAction = typeof value?.action === 'string' ? value.action : '';
  const op = mapActionToGuardOp(rawAction);
  if (!op) return { kind: 'immediate', response: undefined };

  const loc = (deps.localeForBot ?? localeForBot)(larkAppId);
  const appId = typeof value?.app_id === 'string' ? value.app_id : '';
  const chatId = typeof value?.chat_id === 'string' ? value.chat_id : '';
  const topicKey = typeof value?.topic_key === 'string' ? value.topic_key : '';
  const peerKey = typeof value?.peer_key === 'string' ? value.peer_key : '';
  const nonce = typeof value?.nonce === 'string' ? value.nonce : '';

  if (!appId || !chatId || !topicKey || !peerKey || !nonce || appId !== larkAppId) {
    return { kind: 'immediate', response: { toast: { type: 'error', content: t('card.bot_round.toast_expired', undefined, loc) } } };
  }

  const contextChatId = data.context?.open_chat_id;
  if (contextChatId && contextChatId !== chatId) {
    return { kind: 'immediate', response: { toast: { type: 'error', content: t('card.bot_round.toast_expired', undefined, loc) } } };
  }

  const operatorOpenId = data.operator?.open_id;
  if (!operatorOpenId || !operatorOpenId.startsWith('ou_')) {
    return { kind: 'immediate', response: { toast: { type: 'error', content: t('card.bot_round.toast_unauthorized', undefined, loc) } } };
  }

  if (!deps.isAuthorizedHuman({
    larkAppId,
    chatId,
    operatorOpenId,
    operatorUnionId: data.operator?.union_id,
  })) {
    return { kind: 'immediate', response: { toast: { type: 'error', content: t('card.bot_round.toast_unauthorized', undefined, loc) } } };
  }

  const cardMessageId = data.open_message_id ?? data.context?.open_message_id;
  const store = deps.store ?? getBotRoundGuardStore(deps.dataDir);
  const currentPolicyMode = deps.getCurrentPolicyMode?.(appId, chatId);
  const currentPolicyMaxRounds = deps.getCurrentPolicyMaxRounds?.(appId, chatId);
  const coHostedPeers = deps.listAuthorizedCoHostedPeers?.({
    excludeAppId: appId,
    chatId,
    operatorOpenId,
    operatorUnionId: data.operator?.union_id,
  });
  const result = store.resolveConfirmAction({
    appId,
    chatId,
    topicKey,
    peerKey,
    nonce,
    action: op,
    cardMessageId,
    currentPolicyMode,
    currentPolicyMaxRounds,
    operatorUnionId: data.operator?.union_id,
    coHostedPeers,
    now: deps.now?.(),
  });

  if (!result.ok) {
    return { kind: 'immediate', response: { toast: { type: 'error', content: t('card.bot_round.toast_expired', undefined, loc) } } };
  }

  return { kind: 'settled', loc, store, chatId, topicKey, peerKey, currentPolicyMode, result };
}

/**
 * Synchronous handler for Feishu interactive card clicks (unit tests / sync callers).
 * Leases approved rows before replay and ACKs ONLY after `replayHeldMessage` succeeds;
 * thrown errors release the lease so rows survive durably in SQLite and the result
 * card accurately reports deferred recovery.
 */
export function handleBotRoundConfirmCardAction(
  data: BotRoundCardActionData,
  larkAppId: string,
  deps: BotRoundCardActionDeps,
): any {
  const settled = settleBotRoundCardCore(data, larkAppId, deps);
  if (settled.kind === 'immediate') return settled.response;
  const { loc, store, result } = settled;

  let localDeferredCount = 0;
  if (result.localNonce) {
    if (!deps.replayHeldMessage) {
      localDeferredCount = result.localHeldCount;
    } else {
      const leased = store.leaseApprovedHeldMessages(larkAppId, result.localNonce, {
        now: deps.now?.(),
        ownerId: deps.ownerId,
        isOwnerAlive: deps.isOwnerAlive,
        isPairResetAuthorized: deps.isPairResetAuthorized,
        evaluateRow: deps.validateLocalReplayRow,
      });
      for (const item of leased) {
        if (store.isHeldMessageInvalidatedByHumanReset({
          appId: larkAppId,
          messageId: item.messageId,
          chatId: item.meta.chatId,
          isPairResetAuthorized: deps.isPairResetAuthorized,
          now: deps.now?.(),
        })) {
          store.ackApprovedHeldMessage(larkAppId, item.nonce, item.messageId, item.claimToken);
          continue;
        }
        store.beginApprovedDelivery(larkAppId, item.nonce, item.messageId, item.claimToken);
        try {
          const maybePromise = deps.replayHeldMessage(item.payload, larkAppId, { messageId: item.messageId });
          if (maybePromise && typeof (maybePromise as Promise<unknown>).then === 'function') {
            void Promise.resolve(maybePromise).then(
              () => {
                store.ackApprovedHeldMessage(larkAppId, item.nonce, item.messageId, item.claimToken);
                store.endApprovedDelivery(larkAppId, item.nonce, item.messageId, item.claimToken);
              },
              () => {
                store.releaseApprovedHeldMessageClaim(larkAppId, item.nonce, item.messageId, item.claimToken);
                store.endApprovedDelivery(larkAppId, item.nonce, item.messageId, item.claimToken);
              },
            );
          } else {
            store.ackApprovedHeldMessage(larkAppId, item.nonce, item.messageId, item.claimToken);
            store.endApprovedDelivery(larkAppId, item.nonce, item.messageId, item.claimToken);
          }
        } catch {
          store.releaseApprovedHeldMessageClaim(larkAppId, item.nonce, item.messageId, item.claimToken);
          store.endApprovedDelivery(larkAppId, item.nonce, item.messageId, item.claimToken);
          localDeferredCount += 1;
        }
      }
    }
  }

  let peerDeferredCount = 0;
  if (result.peerReplayTargets && result.peerReplayTargets.length > 0) {
    for (const target of result.peerReplayTargets) {
      if (deps.notifyPeerReplay) {
        try {
          const outcome = deps.notifyPeerReplay(target.appId, target.nonce);
          if (outcome === 'deferred_offline') peerDeferredCount += 1;
        } catch {
          peerDeferredCount += 1;
        }
      } else if (deps.replayHeldMessage) {
        const peerLeased = store.leaseApprovedHeldMessages(target.appId, target.nonce, {
          now: deps.now?.(),
          ownerId: deps.ownerId,
        });
        for (const item of peerLeased) {
          try {
            deps.replayHeldMessage(item.payload, target.appId, { messageId: item.messageId });
            store.ackApprovedHeldMessage(target.appId, item.nonce, item.messageId, item.claimToken);
          } catch {
            store.releaseApprovedHeldMessageClaim(target.appId, item.nonce, item.messageId, item.claimToken);
            peerDeferredCount += 1;
          }
        }
      }
    }
  }

  return buildBotRoundResultCard({
    action: result.action,
    completedRounds: result.completedRounds,
    newBudget: result.newBudget,
    continueStep: result.continueStep,
    peerName: result.peerName,
    localDeferredCount,
    peerDeferredCount,
    locale: loc,
  });
}

/**
 * Async handler used by production `card-handler.ts`:
 *  1. Commits approval while keeping local and peer held rows durable (`approved = 1`).
 *  2. Leases and awaits durable local delivery (`resumeBotRoundMessage`), ACKing each
 *     row ONLY after delivery resolves and releasing the lease on failure.
 *  3. Awaits bounded loopback peer wakeup so the returned result card accurately
 *     reports whether local or co-hosted peer recovery is deferred.
 */
export async function handleBotRoundConfirmCardActionAsync(
  data: BotRoundCardActionData,
  larkAppId: string,
  deps: BotRoundCardActionDeps,
): Promise<any> {
  const settled = settleBotRoundCardCore(data, larkAppId, deps);
  if (settled.kind === 'immediate') return settled.response;
  const { loc, store, chatId, topicKey, peerKey, currentPolicyMode, result } = settled;
  const nowFn = deps.now ?? (() => Date.now());
  const renewIntervalMs = Math.max(100, Math.floor(BOT_ROUND_CLAIM_LEASE_MS / 3));

  const deliverSingleNonce = async (
    targetAppId: string,
    targetNonce: string,
    validateRow?: (meta: ApprovedHeldMessageMeta) => ApprovedHeldMessageDecision,
  ): Promise<{ deferred: number; enqueuedPrimary: number }> => {
    let deferred = 0;
    let enqueuedPrimary = 0;
    const attemptedKeys = new Set<string>();
    for (;;) {
      const leased = store.leaseApprovedHeldMessages(targetAppId, targetNonce, {
        now: nowFn(),
        ownerId: deps.ownerId,
        limit: 1,
        excludeKeys: attemptedKeys,
        isOwnerAlive: deps.isOwnerAlive,
        isPairResetAuthorized: deps.isPairResetAuthorized,
        evaluateRow: validateRow,
      });
      if (leased.length === 0) break;
      const item = leased[0]!;
      attemptedKeys.add(`${item.nonce}\0${item.messageId}`);
      store.beginApprovedDelivery(targetAppId, item.nonce, item.messageId, item.claimToken);
      const renewTimer = setInterval(() => {
        try {
          store.renewApprovedHeldMessageLease(
            targetAppId, item.nonce, item.messageId, item.claimToken, nowFn(), deps.ownerId,
          );
        } catch { /* ignore */ }
      }, renewIntervalMs);
      renewTimer.unref?.();
      try {
        if (store.isHeldMessageInvalidatedByHumanReset({
          appId: targetAppId,
          messageId: item.messageId,
          chatId: item.meta.chatId,
          isPairResetAuthorized: deps.isPairResetAuthorized,
          now: nowFn(),
        })) {
          store.ackApprovedHeldMessage(targetAppId, item.nonce, item.messageId, item.claimToken);
          continue;
        }
        const rawOutcome = await deps.replayHeldMessage!(item.payload, targetAppId, { messageId: item.messageId });
        const outcome = normalizeBotRoundReplayOutcome(rawOutcome);
        let staleAfterCallback = false;
        try {
          staleAfterCallback = store.isHeldMessageInvalidatedByHumanReset({
            appId: targetAppId,
            messageId: item.messageId,
            chatId: item.meta.chatId,
            isPairResetAuthorized: deps.isPairResetAuthorized,
            now: nowFn(),
          });
        } catch (postErr) {
          if (outcome.kind !== 'admitted') throw postErr;
        }
        if (outcome.kind === 'admitted' || outcome.kind === 'invalidated' || staleAfterCallback) {
          store.ackApprovedHeldMessage(targetAppId, item.nonce, item.messageId, item.claimToken);
          if (outcome.kind === 'admitted' && outcome.reason === 'enqueued_primary' && !staleAfterCallback) {
            enqueuedPrimary += 1;
          }
        } else {
          store.releaseApprovedHeldMessageClaim(targetAppId, item.nonce, item.messageId, item.claimToken);
          deferred += 1;
        }
      } catch {
        try {
          store.releaseApprovedHeldMessageClaim(targetAppId, item.nonce, item.messageId, item.claimToken);
        } catch { /* retain durable row if store momentarily unavailable */ }
        deferred += 1;
      } finally {
        clearInterval(renewTimer);
        store.endApprovedDelivery(targetAppId, item.nonce, item.messageId, item.claimToken);
      }
    }
    return { deferred, enqueuedPrimary };
  };

  let localDeferredCount = 0;
  let localEnqueuedPrimaryCount = 0;
  if (result.localNonce) {
    if (!deps.replayHeldMessage) {
      localDeferredCount = result.localHeldCount;
    } else {
      const localDelivery = await deliverSingleNonce(larkAppId, result.localNonce, deps.validateLocalReplayRow);
      localDeferredCount = localDelivery.deferred;
      localEnqueuedPrimaryCount = localDelivery.enqueuedPrimary;
    }
  }
  if (localDeferredCount > 0) {
    deps.onLocalReplayRetryNeeded?.();
  }

  let peerDeferredCount = 0;
  if (result.peerReplayTargets && result.peerReplayTargets.length > 0) {
    for (const target of result.peerReplayTargets) {
      if (deps.notifyPeerReplay) {
        try {
          const outcome = await deps.notifyPeerReplay(target.appId, target.nonce);
          if (outcome === 'deferred_offline') peerDeferredCount += 1;
        } catch {
          peerDeferredCount += 1;
        }
      } else if (deps.replayHeldMessage) {
        peerDeferredCount += (await deliverSingleNonce(target.appId, target.nonce)).deferred;
      }
    }
  }

  // If excess unapproved overflow remains:
  //  - Under `unlimited`, always surface the follow-up confirm card immediately.
  //  - Under `confirm`, trigger drain unless approved rows were just enqueued into
  //    Durable Inbox (`localEnqueuedPrimaryCount > 0`), where the primary consumer
  //    will admit/complete/release them and trigger drain in turn without emitting
  //    a premature Card #2 ahead of the just-approved primary event.
  if (
    result.localOverflowCount > 0
    && deps.onLocalOverflowNeedsCard
    && (currentPolicyMode === 'unlimited' || localEnqueuedPrimaryCount === 0)
  ) {
    try {
      await deps.onLocalOverflowNeedsCard({ appId: larkAppId, chatId, topicKey, peerKey });
    } catch { /* overflow remains durably persisted for startup/next recovery */ }
  }

  return buildBotRoundResultCard({
    action: result.action,
    completedRounds: result.completedRounds,
    newBudget: result.newBudget,
    continueStep: result.continueStep,
    peerName: result.peerName,
    localDeferredCount,
    peerDeferredCount,
    locale: loc,
  });
}
