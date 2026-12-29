import { getBot } from '../bot-registry.js';
import { addReaction, removeReaction } from '../im/lark/client.js';
import { oncallPrivateIntakeEnabled } from '../services/oncall-group-policy.js';
import { resolveVcMeetingImTurnOrigin } from '../services/vc-meeting-send-policy.js';
import { dutyStreamingCardSuppressed } from '../utils/duty-turn.js';
import { logger } from '../utils/logger.js';
import { isSilentMessageListenerSession } from './message-listener-silence.js';
import { RECEIVED_REACTION_EMOJI_TYPE, SUBSTITUTE_RECEIVED_REACTION_EMOJI_TYPE } from './pending-response.js';
import { privateReplyEnabled } from './private-reply.js';
import { isPersonalSubstituteTurn, isSubstituteTurn } from './reply-target.js';
import type { DaemonSession } from './types.js';
import type { ForkWorkerOptions } from './worker-pool.js';
import {
  addOwnerReactionViaPrivateBot,
  deleteOwnerReactionViaPrivateBot,
  type OwnerBotUserDeps,
} from './owner-bot-user-send.js';

export function streamingCardDisabledFor(ds: DaemonSession, turnId?: string): boolean {
  if (dutyStreamingCardSuppressed(ds, turnId)) return true;
  if (isSilentMessageListenerSession(ds.session)) return true;
  if (privateReplyEnabled(ds.session, turnId ?? ds.currentTurnId)) return true;
  if (isPersonalSubstituteTurn(ds, turnId)) return true;
  if (ds.streamingCardForced) return false;
  try {
    const cfg = getBot(ds.larkAppId).config;
    return (ds.chatType !== 'p2p' && oncallPrivateIntakeEnabled(cfg.oncallGroup, ds.chatId)) || cfg.disableStreamingCard === true
      || (!!ds.chatId && !!cfg.noCardChats?.includes(ds.chatId))
      // Substitute (avatar-style) turns hide the streaming card per-turn: the
      // shared chat-scope session serves substitute AND direct @bot turns, so a
      // session-level latch would permanently kill cards for normal turns too.
      // Callers with a turnId (turn reactions) get an exact per-turn answer.
      || isSubstituteTurn(ds, turnId);
  } catch { return false; }
}

function silentTurnReactionsFor(ds: DaemonSession): boolean {
  if (isSilentMessageListenerSession(ds.session)) return true;
  try {
    return getBot(ds.larkAppId).config.silentTurnReactions === true;
  } catch { return false; }
}

function receivedReactionEmojiFor(ds: DaemonSession, fallbackEmoji?: string): string {
  try {
    // A bot-level choice applies to ordinary and substitute turns alike. The
    // caller-provided substitute marker is only the fallback when unconfigured.
    return getBot(ds.larkAppId).config.receivedReactionEmoji || fallbackEmoji || RECEIVED_REACTION_EMOJI_TYPE;
  } catch { return fallbackEmoji || RECEIVED_REACTION_EMOJI_TYPE; }
}

export function privateBotP2pReactionPolicy(
  ds: DaemonSession,
  turnId: string,
): { openId: string; unionId?: string; emojiType: string } | undefined {
  const policy = ds.session.replyTargets?.[turnId]?.substituteOwnerPolicy;
  if (policy?.transport !== 'private-bot' || !policy.personalOwner?.openId || !policy.privateBotReactionEmoji) {
    return undefined;
  }
  return {
    openId: policy.personalOwner.openId,
    ...(policy.personalOwner.unionId ? { unionId: policy.personalOwner.unionId } : {}),
    emojiType: policy.privateBotReactionEmoji,
  };
}

/** Native P2P receipt failures are presentation-only and never fall back to the
 * Bot identity. The final user-token post remains the authoritative delivery. */
export function startPrivateBotP2pReaction(
  ds: DaemonSession,
  messageId: string,
  turnId: string,
  deps: OwnerBotUserDeps = {},
): Promise<string | undefined> | undefined {
  const policy = privateBotP2pReactionPolicy(ds, turnId);
  if (!policy || !messageId.startsWith('om_')
      || ds.pendingAckReactions?.some(ack => ack.messageId === messageId)) return undefined;
  let bot;
  try { bot = getBot(ds.larkAppId).config; }
  catch { return undefined; }
  return addOwnerReactionViaPrivateBot({
    bot,
    openId: policy.openId,
    messageId,
    emojiType: policy.emojiType,
  }, deps).then(outcome => {
    if (!outcome.ok) {
      logger.debug(`[personal-substitute-native-p2p] reaction add failed code=${outcome.code} message=${messageId}`);
      return undefined;
    }
    return outcome.reactionId;
  }).catch(() => undefined);
}

export async function deletePrivateBotP2pReaction(
  ds: DaemonSession,
  messageId: string,
  turnId: string,
  reactionId: string,
  deps: OwnerBotUserDeps = {},
): Promise<boolean> {
  const policy = privateBotP2pReactionPolicy(ds, turnId);
  if (!policy) return false;
  try {
    const outcome = await deleteOwnerReactionViaPrivateBot({
      bot: getBot(ds.larkAppId).config,
      openId: policy.openId,
      messageId,
      reactionId,
    }, deps);
    if (!outcome.ok) {
      logger.debug(`[personal-substitute-native-p2p] reaction delete failed code=${outcome.code} message=${messageId}`);
    }
  } catch {
    // A cosmetic receipt never changes the final-answer outcome.
  }
  return true;
}

export function startTurnReceivedReaction(
  ds: DaemonSession,
  messageId: string,
  turnId: string,
  fallbackEmoji?: string,
): Promise<string | undefined> | undefined {
  if (ds.session.replyTargets?.[turnId]?.substituteOwnerPolicy?.transport === 'private-bot') {
    if (silentTurnReactionsFor(ds)) return undefined;
    return startPrivateBotP2pReaction(ds, messageId, turnId);
  }
  if (ds.session.substitutePersonalBridge === true || !messageId.startsWith('om_')
    || (ds.session.vcMeetingReceiver && resolveVcMeetingImTurnOrigin(ds.session, messageId))
    || !streamingCardDisabledFor(ds, turnId)
    || silentTurnReactionsFor(ds)
    || ds.pendingAckReactions?.some(ack => ack.messageId === messageId)) return undefined;

  return addReaction(ds.larkAppId, messageId, receivedReactionEmojiFor(ds, fallbackEmoji)).catch((error: unknown) => {
    logger.debug(`[reaction] received add failed for ${messageId}: ${String(error)}`);
    return undefined;
  });
}

/** The fork may be deferred or rejected. Keep the receipt write alongside
 * the admitted worker so completion or retirement can settle it in order. */
export function observeAutoWorktreeOpeningReaction(
  ds: DaemonSession,
  messageId: string,
  turnId: string,
  sessionStillActive: () => boolean,
): ForkWorkerOptions {
  const fallbackEmoji = ds.pendingSubstituteTrigger ? SUBSTITUTE_RECEIVED_REACTION_EMOJI_TYPE : undefined;
  let observed = false;
  return {
    preserveResumeImportSettlement: true,
    onAdmission(admission) {
      const worker = ds.worker;
      if (admission !== 'accepted' || observed || !worker || !sessionStillActive()) return;
      observed = true;
      const pendingReactionId = startTurnReceivedReaction(ds, messageId, turnId, fallbackEmoji);
      if (!pendingReactionId) return;

      const appId = ds.larkAppId;
      const owns = () => sessionStillActive() && ds.session.status === 'active'
        && ds.worker === worker && !worker.killed;
      const receipt = { messageId, turnId, pendingReactionId, owns };
      const discard = () => {
        if (!ds.pendingAckReactions?.includes(receipt)) return;
        ds.pendingAckReactions = ds.pendingAckReactions.filter(ack => ack !== receipt);
        void pendingReactionId.then(reactionId => {
          if (!reactionId) return undefined;
          return privateBotP2pReactionPolicy(ds, turnId)
            ? deletePrivateBotP2pReaction(ds, messageId, turnId, reactionId).then(() => undefined)
            : removeReaction(appId, messageId, reactionId);
        }).catch((error: unknown) => {
          logger.debug(`[reaction] failed to remove received reaction for ${messageId}: ${String(error)}`);
        });
      };
      (ds.pendingAckReactions ??= []).push(receipt);
      // ChildProcess close also follows a spawn error that never emits exit.
      worker.once('close', discard);
      void pendingReactionId.then(reactionId => {
        if (reactionId === undefined || !owns()) discard();
      });
    },
  };
}
