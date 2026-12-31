import { privateReplyEnabled } from './private-reply.js';
/**
 * Reconcile the public streaming card after a closed session is resumed from
 * outside its original topic (for example the current-group `/sessions` card).
 *
 * The caller owns delivery routing and supplies `postCard`; this module owns
 * the lifecycle commit fence, persisted card identity, Pin continuation, and
 * predecessor withdrawal so every resume entry point follows the same order:
 * publish successor -> commit successor -> withdraw predecessor.
 */

import { getBot } from '../bot-registry.js';
import { logger } from '../utils/logger.js';
import { deleteMessage } from '../im/lark/client.js';
import type { DaemonSession } from './types.js';
import { activeSessionKey, sessionAnchorId } from './types.js';
import { persistStreamCardState } from './session-manager.js';
import { fallbackTurnId, frozenReplyContextForTurn, replyTargetKey } from './reply-target.js';
import { personalSubstituteOwnerDmCardIdentityConflict } from './personal-substitute-owner-dm-card.js';
import {
  acquireResumeStreamingCardPostSlot,
  classifyStreamingCardPostError,
  hasDivergentUnknownOutcomeBody,
  hashStreamingCardBody,
  hasUnknownOutcomeHistory,
  invalidateTurnStreamingCardPostSlot,
  recordStreamingCardPostFailure,
  retireStreamingCardPostSlot,
} from './streaming-card-post-slot.js';
import {
  CARD_POSTING_SENTINEL,
  buildStreamingCardJson,
  cachedStreamingCardStatus,
  canCommitStreamingCardPublication,
  collectUsedStreamingCardNonces,
  continuePublishedStreamingCardPinChain,
  rememberPublishedStreamingCardIdentity,
  scheduleCardPatch,
  scheduleUsageLimitPersistenceRetry,
} from './worker-pool.js';

export type ResumeStreamingCardReconcileResult =
  | { status: 'committed'; reposted: boolean; messageId?: string }
  /** The resume itself succeeded, but an owner-DM identity conflict requires
   * leaving the exact current card untouched instead of using the public route. */
  | { status: 'preserved' }
  | { status: 'superseded' };

/**
 * Replace one proven public closed-session card after `resumeSession()` has
 * registered the resumed DaemonSession. If another turn/close/transfer wins
 * while the successor POST is in flight, the fresh-but-stale card is removed
 * and no predecessor is touched.
 */
export async function reconcileResumedStreamingCard(
  ds: DaemonSession,
  staleCardId: string,
  postCard: (cardJson: string, uuid?: string) => Promise<string>,
): Promise<ResumeStreamingCardReconcileResult> {
  // Resume normally reposts through the caller's current public route. A
  // conflicted owner-DM proof cannot authorize that downgrade, nor withdrawing
  // the private predecessor. Leave both untouched for an exact later successor.
  if (personalSubstituteOwnerDmCardIdentityConflict(ds)) {
    // Preservation is not a lifecycle shortcut: resumeSession may have announced
    // the row just before a close, transfer, replacement, or newer turn won.
    // Only the still-active registry owner of this exact card may distinguish a
    // safe preserved outcome from a genuinely superseded resume.
    const preserved = canCommitStreamingCardPublication(ds, {
      session: ds.session,
      larkAppId: ds.larkAppId,
      runtimeKey: activeSessionKey(ds),
      anchorId: sessionAnchorId(ds),
      expectedPriorCardId: ds.streamCardId,
      expectedPriorNonce: ds.streamCardNonce,
      expectedTurnGeneration: ds.streamCardTurnGeneration ?? 0,
    });
    return { status: preserved ? 'preserved' : 'superseded' };
  }
  const botCfg = getBot(ds.larkAppId).config;
  const shouldRepost = !privateReplyEnabled(ds.session) && botCfg.disableStreamingCard !== true
    && !botCfg.noCardChats?.includes(ds.chatId);
  const priorCardId = ds.streamCardId;
  const priorNonce = ds.streamCardNonce;
  const priorReplyTargetKey = ds.streamCardReplyTargetKey;
  const priorGeneration = ds.streamCardTurnGeneration ?? 0;

  let freshCardId: string | undefined;
  let dedupStale = false;
  let bodyHash = '';
  if (shouldRepost) {
    if (priorCardId === CARD_POSTING_SENTINEL) {
      return { status: 'superseded' };
    }
    const destReplyTargetKey = replyTargetKey(frozenReplyContextForTurn(ds, fallbackTurnId(ds, undefined)).target);
    const { slot } = acquireResumeStreamingCardPostSlot(ds, {
      sessionId: ds.session.sessionId,
      larkAppId: ds.larkAppId,
      anchorId: sessionAnchorId(ds),
      replyTargetKey: destReplyTargetKey,
      staleCardId,
      avoidNonces: collectUsedStreamingCardNonces(ds),
    });
    ds.streamCardNonce = slot.nonce;
    // Local resume reactivates the route; the CLI starts on the next message.
    // Render cached state through the same worker-liveness policy as card toggles.
    const cardJson = buildStreamingCardJson(ds, cachedStreamingCardStatus(ds));
    bodyHash = hashStreamingCardBody(cardJson);
    ds.streamCardId = CARD_POSTING_SENTINEL;
    const fence = {
      session: ds.session,
      larkAppId: ds.larkAppId,
      runtimeKey: activeSessionKey(ds),
      anchorId: sessionAnchorId(ds),
      expectedPriorCardId: CARD_POSTING_SENTINEL,
      expectedPriorNonce: slot.nonce,
      expectedTurnGeneration: priorGeneration,
    };
    const restorePrePostIdentity = (): void => {
      if (ds.streamCardId === CARD_POSTING_SENTINEL && ds.streamCardNonce === slot.nonce) {
        ds.streamCardId = priorCardId;
        ds.streamCardNonce = priorNonce;
        ds.streamCardReplyTargetKey = priorReplyTargetKey;
      }
    };
    try {
      freshCardId = await postCard(cardJson, slot.uuid);
    } catch (err) {
      const disposition = classifyStreamingCardPostError(err);
      if (canCommitStreamingCardPublication(ds, fence)
        || (disposition.mayHaveCommitted && ds.session.status === 'active')) {
        recordStreamingCardPostFailure(ds, slot, disposition, bodyHash);
      } else if (disposition.isTargetUnavailable || !hasUnknownOutcomeHistory(slot)) {
        retireStreamingCardPostSlot(ds, slot);
      }
      restorePrePostIdentity();
      throw err;
    }
    dedupStale = hasDivergentUnknownOutcomeBody(slot, bodyHash);
    retireStreamingCardPostSlot(ds, slot);
    if (!freshCardId || !canCommitStreamingCardPublication(ds, fence)) {
      restorePrePostIdentity();
      if (freshCardId) {
        await deleteMessage(ds.larkAppId, freshCardId).catch(() => { /* stale repost */ });
      }
      return { status: 'superseded' };
    }
    ds.streamCardId = freshCardId;
    ds.streamCardReplyTargetKey = destReplyTargetKey;
    rememberPublishedStreamingCardIdentity(ds, freshCardId, priorGeneration);
    invalidateTurnStreamingCardPostSlot(ds);
  } else {
    const fence = {
      session: ds.session,
      larkAppId: ds.larkAppId,
      runtimeKey: activeSessionKey(ds),
      anchorId: sessionAnchorId(ds),
      expectedPriorCardId: priorCardId,
    };
    // No POST means there is no later await at which to validate the route.
    // Check immediately before the synchronous identity commit so a concurrent
    // user turn cannot have promoted another card that we then clear/delete.
    if (!canCommitStreamingCardPublication(ds, fence)) {
      return { status: 'superseded' };
    }
    ds.streamCardId = undefined;
    ds.streamCardNonce = undefined;
    ds.streamCardReplyTargetKey = undefined;
    invalidateTurnStreamingCardPostSlot(ds);
  }

  const patchPublishedSuccessor = (): void => {
    if (!freshCardId) return;
    const latestCardJson = buildStreamingCardJson(ds, cachedStreamingCardStatus(ds));
    if (dedupStale || hashStreamingCardBody(latestCardJson) !== bodyHash) {
      scheduleCardPatch(ds, latestCardJson, undefined, { dedupRetry: { retryIndex: 0 } });
    }
  };
  const committedFence = {
    session: ds.session,
    larkAppId: ds.larkAppId,
    runtimeKey: activeSessionKey(ds),
    anchorId: sessionAnchorId(ds),
    expectedPriorCardId: ds.streamCardId,
    expectedPriorNonce: ds.streamCardNonce,
    expectedTurnGeneration: priorGeneration,
  };
  const finishCommittedPublication = async (): Promise<void> => {
    // A persistence retry can run after a close, transfer, or newer turn. Never
    // continue Pin work or withdraw a predecessor unless the exact committed
    // publication still owns the active route and card generation.
    if (!canCommitStreamingCardPublication(ds, committedFence)) return;
    if (freshCardId) {
      continuePublishedStreamingCardPinChain(ds, freshCardId, priorCardId ? [priorCardId] : []);
    }
    if (staleCardId !== freshCardId) {
      await deleteMessage(ds.larkAppId, staleCardId).catch(() => { /* already withdrawn/expired */ });
    }
  };
  try {
    persistStreamCardState(ds);
  } catch (error) {
    // The successor POST and publication fence already committed. Retry the
    // durable identity even when no future quota deadline remains, and finish
    // predecessor cleanup only after that write has recovered.
    scheduleUsageLimitPersistenceRetry(ds, {
      afterRecovered: () => {
        void finishCommittedPublication().catch(completionError => {
          logger.warn(`[resume] Failed to finish persisted successor publication: ${
            completionError instanceof Error ? completionError.message : String(completionError)
          }`);
        });
      },
    });
    // Do not strand the successor's older body (for example a retry-ready
    // deadline that landed during the POST) until another worker frame arrives.
    // The normal fenced retry owns delivery if this immediate PATCH fails.
    try { patchPublishedSuccessor(); } catch (patchError) {
      logger.warn(`[resume] Failed to reconcile published successor after persistence error: ${
        patchError instanceof Error ? patchError.message : String(patchError)
      }`);
    }
    throw error;
  }
  patchPublishedSuccessor();
  await finishCommittedPublication();
  return { status: 'committed', reposted: shouldRepost, ...(freshCardId ? { messageId: freshCardId } : {}) };
}
