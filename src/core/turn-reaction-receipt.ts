import { getBot } from '../bot-registry.js';
import { addReaction, removeReaction } from '../im/lark/client.js';
import {
  extractLarkBusinessCode,
  isInvalidReactionLarkError,
  LARK_CODE_APP_SCOPE_MISSING,
  LARK_CODE_MESSAGE_DELETED,
  LARK_CODE_MESSAGE_WITHDRAWN,
  LARK_CODE_REACTION_TYPE_INVALID,
  LarkInvalidReactionError,
} from '../im/lark/lark-errors.js';
import { oncallPrivateIntakeEnabled } from '../services/oncall-group-policy.js';
import { resolveVcMeetingImTurnOrigin } from '../services/vc-meeting-send-policy.js';
import { dutyStreamingCardSuppressed } from '../utils/duty-turn.js';
import { logger } from '../utils/logger.js';
import { isSilentMessageListenerSession } from './message-listener-silence.js';
import { personalSubstituteOwnerDmRequired } from './personal-substitute-owner-dm-card.js';
import {
  DEFAULT_NATIVE_P2P_DONE_REACTION_EMOJI,
} from './personal-substitute-config.js';
import type { SubstituteOwnerTurnPolicy } from '../types.js';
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
  if (personalSubstituteOwnerDmRequired(ds, turnId)) return true;
  if (ds.streamingCardForced) return false;
  try {
    const cfg = getBot(ds.larkAppId).config;
    return (ds.chatType !== 'p2p' && oncallPrivateIntakeEnabled(cfg.oncallGroup, ds.chatId)) || cfg.disableStreamingCard === true
      || (!!ds.chatId && !!cfg.noCardChats?.includes(ds.chatId))
      // Substitute (avatar-style) turns hide the streaming card per-turn: the
      // shared chat-scope session serves substitute AND direct @bot turns, so a
      // session-level latch would permanently kill cards for normal turns too.
      // Bot-WS personal group turns follow ordinary group card policy instead.
      // Callers with a turnId (turn reactions) get an exact per-turn answer.
      || (isSubstituteTurn(ds, turnId) && !isPersonalSubstituteTurn(ds, turnId));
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

export function isNativeDirectOwnerPolicy(policy?: SubstituteOwnerTurnPolicy): boolean {
  return policy?.transport === 'private-bot'
    || policy?.personalBridge?.source?.nativeP2p === true
    || policy?.personalBridge?.source?.nativeGroup === true;
}

export type PrivateBotReactionPolicySnapshot = {
  openId: string;
  unionId?: string;
  emojiType: string;
  doneEmojiType: string | null;
};

export function privateBotP2pReactionPolicy(
  ds: DaemonSession,
  turnId: string,
): PrivateBotReactionPolicySnapshot | undefined {
  const policy = ds.session.replyTargets?.[turnId]?.substituteOwnerPolicy;
  if (!isNativeDirectOwnerPolicy(policy) || !policy?.personalOwner?.openId) {
    return undefined;
  }
  const openId = policy.personalOwner.openId;
  const unionId = policy.personalOwner.unionId;
  if (policy.personalReaction) {
    if (!policy.personalReaction.enabled) return undefined;
    return {
      openId,
      ...(unionId ? { unionId } : {}),
      emojiType: policy.personalReaction.processingEmoji,
      doneEmojiType: policy.personalReaction.doneEmoji,
    };
  }
  if (!policy.privateBotReactionEmoji) return undefined;
  const doneEmojiType = policy.privateBotDoneReactionEmoji !== undefined
    ? (policy.privateBotDoneReactionEmoji.trim() || null)
    : DEFAULT_NATIVE_P2P_DONE_REACTION_EMOJI;
  return {
    openId,
    ...(unionId ? { unionId } : {}),
    emojiType: policy.privateBotReactionEmoji,
    doneEmojiType,
  };
}

/** Add a done reaction strictly via the private Bot's owner `user_access_token`.
 * Never falls back to Bot `tenant_access_token`. Presentation-only: failures
 * (including missing `im:message.reactions:write_only` scope) are logged at
 * debug and never block or alter final delivery. */
export async function addPrivateBotP2pDoneReaction(
  ds: DaemonSession,
  messageId: string,
  turnId: string,
  emojiType: string,
  deps: OwnerBotUserDeps = {},
  policyOverride?: PrivateBotReactionPolicySnapshot,
): Promise<boolean> {
  const policy = policyOverride ?? privateBotP2pReactionPolicy(ds, turnId);
  if (!policy || !messageId.startsWith('om_') || !emojiType.trim()) return false;
  let bot;
  try { bot = getBot(ds.larkAppId).config; }
  catch { return false; }
  try {
    const outcome = await addOwnerReactionViaPrivateBot({
      bot,
      openId: policy.openId,
      messageId,
      emojiType: emojiType.trim(),
    }, deps);
    if (!outcome.ok) {
      logger.debug(`[personal-substitute-native-p2p] done reaction add failed code=${outcome.code} message=${messageId}`);
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Drain pending native personal-substitute processing reactions on worker
 * crash, forced close, or process retirement. Removes only exact acknowledged
 * reaction IDs asynchronously, never blocks teardown, and never adds DONE. */
export function cleanupPendingNativeAckReactions(
  ds: DaemonSession,
  deps: OwnerBotUserDeps = {},
): void {
  ds.deliveredNativeOwnerTurns?.clear();
  const pending = ds.pendingAckReactions;
  if (!pending?.length) return;
  const nativeEntries: typeof pending = [];
  const remaining: typeof pending = [];
  for (const ack of pending) {
    const turnId = ack.turnId ?? ack.messageId;
    const policy = ack.nativePolicy ?? privateBotP2pReactionPolicy(ds, turnId);
    if (policy) {
      nativeEntries.push({ ...ack, nativePolicy: policy });
    } else {
      remaining.push(ack);
    }
  }
  if (nativeEntries.length === 0) return;
  ds.pendingAckReactions = remaining;
  for (const ack of nativeEntries) {
    const turnId = ack.turnId ?? ack.messageId;
    const resolveId = ack.pendingReactionId
      ? ack.pendingReactionId.catch(() => undefined)
      : Promise.resolve(ack.reactionId);
    void resolveId.then(reactionId => {
      if (!reactionId) return;
      return deletePrivateBotP2pReaction(ds, ack.messageId, turnId, reactionId, deps, ack.nativePolicy);
    }).catch(() => {});
  }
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
  policyOverride?: PrivateBotReactionPolicySnapshot,
): Promise<boolean> {
  const policy = policyOverride ?? privateBotP2pReactionPolicy(ds, turnId);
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

export type TurnReactionAddStage = 'received' | 'done' | 'btw';

export interface TurnReactionAddFailureContext {
  larkAppId: string;
  messageId: string;
  stage: TurnReactionAddStage;
  emojiType: string;
  error: unknown;
}

export interface TurnReactionAddFailureDiagnosis {
  level: 'warn' | 'debug';
  reason: 'invalid_emoji_type' | 'missing_scope' | 'withdrawn_or_deleted' | 'circuit_open' | 'transport_disabled' | 'api_or_network';
  message: string;
  larkCode?: number;
  httpStatus?: number;
}

function reactionErrorHttpStatus(error: unknown): number | undefined {
  if (error instanceof LarkInvalidReactionError) return error.httpStatus;
  if (!error || typeof error !== 'object') return undefined;
  const record = error as { response?: { status?: unknown }; status?: unknown; httpStatus?: unknown };
  const status = record.response?.status ?? record.status ?? record.httpStatus;
  return typeof status === 'number' && Number.isFinite(status) ? status : undefined;
}

function safeReactionDetail(error: unknown): string {
  // Never dump Axios config, request headers (Authorization Bearer), or stack.
  let raw: string | undefined;
  if (error && typeof error === 'object') {
    const record = error as {
      larkMsg?: unknown;
      response?: { data?: { msg?: unknown; log_id?: unknown } };
      code?: unknown;
      message?: unknown;
    };
    const larkMsg = typeof record.response?.data?.msg === 'string' && record.response.data.msg.trim()
      ? record.response.data.msg.trim()
      : typeof record.larkMsg === 'string' && record.larkMsg.trim()
        ? record.larkMsg.trim()
        : undefined;
    const logId = typeof record.response?.data?.log_id === 'string' && record.response.data.log_id.trim()
      ? record.response.data.log_id.trim()
      : undefined;
    if (larkMsg) {
      raw = logId ? `${larkMsg} log_id=${logId}` : larkMsg;
    } else if (typeof record.message === 'string' && record.message.trim()) {
      raw = typeof record.code === 'string' && record.code && !record.message.includes(record.code)
        ? `${record.code} ${record.message}`
        : record.message;
    }
  }
  raw ??= error instanceof Error ? error.message : String(error);
  return raw
    .replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 240);
}

/**
 * Classify a best-effort IM turn reaction add failure into a single-line triage
 * message without ever blocking message handling or leaking tokens/message text.
 *
 * Normal churn (withdrawn/deleted message) and already-logged global states
 * (open circuit, apiOnly transport) stay at `debug`; invalid `emoji_type`
 * (`231001`), missing permission (`99991672`), and unexpected API/network
 * failures emit an actionable `warn` visible in standard daemon logs.
 */
export function diagnoseTurnReactionAddFailure(
  ctx: TurnReactionAddFailureContext,
): TurnReactionAddFailureDiagnosis {
  const safeEmoji = ctx.emojiType.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 128) || '(empty)';
  const larkCode = extractLarkBusinessCode(ctx.error);
  const httpStatus = reactionErrorHttpStatus(ctx.error);
  const httpPart = httpStatus !== undefined ? ` httpStatus=${httpStatus}` : '';
  const codePart = larkCode !== undefined ? ` code=${larkCode}` : '';
  const errorName = ctx.error && typeof ctx.error === 'object' ? (ctx.error as { name?: unknown }).name : undefined;

  if (errorName === 'LarkTransportDisabledError') {
    return {
      level: 'debug',
      reason: 'transport_disabled',
      message: `[reaction] ${ctx.stage} reaction skipped (apiOnly) appId=${ctx.larkAppId} messageId=${ctx.messageId} emojiType=${safeEmoji}`,
    };
  }
  if (errorName === 'LarkCircuitOpenError') {
    return {
      level: 'debug',
      reason: 'circuit_open',
      message: `[reaction] ${ctx.stage} reaction skipped (circuit open) appId=${ctx.larkAppId} messageId=${ctx.messageId} emojiType=${safeEmoji}`,
    };
  }
  if (
    errorName === 'MessageWithdrawnError'
    || larkCode === LARK_CODE_MESSAGE_WITHDRAWN
    || larkCode === LARK_CODE_MESSAGE_DELETED
  ) {
    return {
      level: 'debug',
      reason: 'withdrawn_or_deleted',
      larkCode,
      httpStatus,
      message: `[reaction] ${ctx.stage} reaction skipped (message withdrawn/deleted) appId=${ctx.larkAppId} messageId=${ctx.messageId} emojiType=${safeEmoji}${codePart}${httpPart}`,
    };
  }
  if (isInvalidReactionLarkError(ctx.error)) {
    const configKey = ctx.stage === 'done' ? 'doneReactionEmoji' : 'receivedReactionEmoji';
    return {
      level: 'warn',
      reason: 'invalid_emoji_type',
      larkCode: LARK_CODE_REACTION_TYPE_INVALID,
      httpStatus,
      message: `[reaction] ${ctx.stage} reaction rejected by Feishu (appId=${ctx.larkAppId} messageId=${ctx.messageId} emojiType=${safeEmoji} code=${LARK_CODE_REACTION_TYPE_INVALID}${httpPart}): `
        + `invalid or wrong-case emoji_type; check ${configKey} in Bot settings or bots.json `
        + '(Feishu emoji_type is case-sensitive, e.g. THUMBSUP, ThumbsDown, Fire, Hundred, GoGoGo, DONE)',
    };
  }
  if (larkCode === LARK_CODE_APP_SCOPE_MISSING) {
    return {
      level: 'warn',
      reason: 'missing_scope',
      larkCode,
      httpStatus,
      message: `[reaction] ${ctx.stage} reaction denied (appId=${ctx.larkAppId} messageId=${ctx.messageId} emojiType=${safeEmoji} code=${LARK_CODE_APP_SCOPE_MISSING}${httpPart}): `
        + 'missing Feishu reaction permission (check im:message.reactions:write_only or im:message scope)',
    };
  }
  const detail = safeReactionDetail(ctx.error);
  return {
    level: 'warn',
    reason: 'api_or_network',
    larkCode,
    httpStatus,
    message: `[reaction] ${ctx.stage} reaction failed (appId=${ctx.larkAppId} messageId=${ctx.messageId} emojiType=${safeEmoji}${codePart}${httpPart}): ${detail}`,
  };
}

export function logTurnReactionAddFailure(ctx: TurnReactionAddFailureContext): TurnReactionAddFailureDiagnosis {
  const diagnosis = diagnoseTurnReactionAddFailure(ctx);
  if (diagnosis.level === 'warn') logger.warn(diagnosis.message);
  else logger.debug(diagnosis.message);
  return diagnosis;
}

export function startTurnReceivedReaction(
  ds: DaemonSession,
  messageId: string,
  turnId: string,
  fallbackEmoji?: string,
  privateBotDeps: OwnerBotUserDeps = {},
): Promise<string | undefined> | undefined {
  if (privateBotP2pReactionPolicy(ds, turnId)) {
    if (silentTurnReactionsFor(ds)) return undefined;
    return startPrivateBotP2pReaction(ds, messageId, turnId, privateBotDeps);
  }
  if (ds.session.substitutePersonalBridge === true
    || ds.session.substitutePersonalSession === true
    || isPersonalSubstituteTurn(ds, turnId)
    || !messageId.startsWith('om_')
    || (ds.session.vcMeetingReceiver && resolveVcMeetingImTurnOrigin(ds.session, messageId))
    || !streamingCardDisabledFor(ds, turnId)
    || silentTurnReactionsFor(ds)
    || ds.pendingAckReactions?.some(ack => ack.messageId === messageId)) return undefined;

  const emojiType = receivedReactionEmojiFor(ds, fallbackEmoji);
  return addReaction(ds.larkAppId, messageId, emojiType).catch((error: unknown) => {
    logTurnReactionAddFailure({
      larkAppId: ds.larkAppId,
      messageId,
      stage: 'received',
      emojiType,
      error,
    });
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
  if (ds.session.substitutePersonalBridge === true
      || ds.session.substitutePersonalSession === true
      || isPersonalSubstituteTurn(ds, turnId)) {
    return { preserveResumeImportSettlement: true };
  }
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
        if (!owns() || (reactionId === undefined && !privateBotP2pReactionPolicy(ds, turnId))) discard();
      });
    },
  };
}
