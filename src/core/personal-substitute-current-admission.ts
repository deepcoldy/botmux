import { getBot, type BotConfig } from '../bot-registry.js';
import type { Session, SubstituteTrigger } from '../types.js';
import { isPersonalSubstituteOwnerMessage } from '../services/personal-substitute-state-store.js';
import { isSubstituteEnabledForChat } from '../services/substitute-chat-toggle-store.js';
import { isNativeTopicId } from './native-topic-id.js';
import {
  personalSubstituteNativeGroupActive,
  personalSubstituteNativeP2pActive,
  personalSubstituteNativeP2pOwner,
  personalSubstituteNativeP2pOwnerTransport,
} from './personal-substitute-config.js';
import { personalSubstituteInboundRoute } from './personal-substitute-inbound-source.js';
import { planPersonalReplyForAdmission, samePersonalTarget } from './personal-substitute-reply-plan.js';
import type { SubstituteReadOnlyTurnPolicy } from './substitute-mode-policy.js';
import { personalSubstituteSessionLaneForTurn } from './personal-substitute-session-lane.js';
import { supportsSubstituteDelivery } from './personal-substitute-target-policy.js';
import {
  evaluatePersonalSubstituteGate,
  isPersonalSubstituteNativeOwnerColleagueDm,
  isPersonalSubstituteOwnerSender,
  personalSubstituteOwnerIdentityConflict,
  personalSubstituteOwnerIdentityMatchesAnyTarget,
  personalSubstituteTargetIsCurrent,
  personalSubstituteTrustAdmission,
  resolveEffectiveSubstituteMode,
  type EffectiveSubstituteMode,
} from './personal-substitute-runtime.js';

export interface PersonalSubstituteCurrentAdmissionResult {
  rejection?: string;
  legacyBridgeGroupPrefixProof?: { external: boolean };
}

/** The complete policy decision shared by initial admission and the async
 * post-queue/restore revalidation. Only the caller's clock and live config move;
 * every authored-request fact stays frozen on the trigger. */
export function validatePersonalSubstituteCurrentAdmission(args: {
  larkAppId: string;
  bot: BotConfig;
  chatId: string;
  personalBridgeInbound?: true;
  trigger: SubstituteTrigger;
  mode: EffectiveSubstituteMode | undefined;
  /** Test harnesses may observe the same gate invocation; production uses the shared default. */
  evaluateGate?: typeof evaluatePersonalSubstituteGate;
}): PersonalSubstituteCurrentAdmissionResult {
  const { larkAppId, bot, chatId, personalBridgeInbound, trigger, mode } = args;
  const evaluateGate = args.evaluateGate ?? evaluatePersonalSubstituteGate;
  let legacyBridgeGroupPrefixProof: { external: boolean } | undefined;
  const personalSource = trigger.personalSubstitute === true || trigger.ownerPolicy?.personal === true;
  if (personalSource !== (mode?.personalSubstitute !== undefined)) return { rejection: 'personal_policy_changed' };
  if (personalSource && !trigger.personalEvidence) return { rejection: 'personal_policy_changed' };
  if (personalSource && mode?.personalSubstitute && trigger.personalEvidence) {
    const evidence = trigger.personalEvidence;
    const source = evidence.bridge;
    const nativeP2p = source?.nativeP2p === true;
    const nativeGroup = source?.nativeGroup === true;
    const nativeDirect = nativeP2p || nativeGroup;
    if (nativeP2p && nativeGroup) return { rejection: 'personal_inbound_changed' };
    if (source?.unprefixedRequest && (nativeDirect || source.prefixedRequest || !source.reactionPluginId || !source.replyPlan
        || (source.ownerSelfChat && trigger.ownerPolicy?.ownerSendSignature !== mode.ownerSendSignature))) {
      return { rejection: 'personal_inbound_changed' };
    }
    if ((source?.ownerSelfChat || source?.p2pPeer || source?.unprefixedRequest) && personalBridgeInbound !== true) {
      return { rejection: 'personal_inbound_changed' };
    }
    if (source?.replyPlan) {
      const plan = planPersonalReplyForAdmission(mode.personalSubstitute, { ...source, chatId, chatType: evidence.chatType,
        messageId: evidence.messageId, ownerSelfChat: !!source.ownerSelfChat },
      { ...(nativeP2p ? { nativeP2p: true as const } : {}),
        ...(nativeGroup ? { nativeGroup: true as const } : {}) });
      if (!plan || (source.openChatId ?? source.providerChatId) !== chatId
          || (source.openMessageId ?? source.providerMessageId) !== evidence.messageId
          || plan.anchor !== source.replyPlan.anchor || plan.scope !== source.replyPlan.scope
          || !samePersonalTarget(plan.target, source.replyPlan.target)) return { rejection: 'personal_inbound_changed' };
    }
    const evidenceChatIds = evidence.bridge
      ? [...new Set([evidence.bridge.openChatId, evidence.bridge.providerChatId, evidence.bridge.chatId, chatId].filter((id): id is string => !!id))]
      : [chatId];
    const evidenceMessageIds = evidence.bridge
      ? [...new Set([evidence.bridge.openMessageId, evidence.bridge.providerMessageId, evidence.messageId].filter((id): id is string => !!id))]
      : [evidence.messageId];
    if (!personalSubstituteTargetIsCurrent(trigger.target, mode.targets)) {
      return { rejection: 'personal_gate_target_changed' };
    }
    const ownerIdentityConflict = personalSubstituteOwnerIdentityConflict(mode.targets, evidence.sender);
    const ownerMatchesTarget = personalSubstituteOwnerIdentityMatchesAnyTarget(mode.targets, evidence.sender);
    const externalNativePrefixAllowed = source?.externalPrefixedRequest === true
      && source?.external === true
      && mode.personalSubstitute.allowExternal === true;
    if (nativeP2p) {
      const nativeOwner = personalSubstituteNativeP2pOwner({ targets: mode.targets });
      if (evidence.chatType !== 'p2p' || !personalSubstituteNativeP2pActive(mode.personalSubstitute)
          || !nativeOwner?.openId
          || nativeOwner.openId !== trigger.target.openId
          || evidence.sender.senderType !== 'user'
          || ownerIdentityConflict) {
        return { rejection: 'personal_native_p2p_changed' };
      }
    }
    if (nativeGroup) {
      const nativeOwner = personalSubstituteNativeP2pOwner({ targets: mode.targets });
      const nativeGroupRejected = evidence.chatType !== 'group'
          || (source?.chatMode !== 'group' && source?.chatMode !== 'topic')
          || !personalSubstituteNativeGroupActive(mode.personalSubstitute)
          || (source?.chatMode === 'topic' && !isNativeTopicId(source.threadId))
          || !nativeOwner?.openId || nativeOwner.openId !== trigger.target.openId
          || evidence.sender.senderType !== 'user'
          || ownerIdentityConflict
          || (source?.prefixedRequest !== true && !externalNativePrefixAllowed);
      if (nativeGroupRejected) return { rejection: 'personal_native_group_changed' };
    }
    const expectedTransport = nativeDirect
      ? personalSubstituteNativeP2pOwnerTransport(mode.personalSubstitute)
      : mode.personalSubstitute.transport ?? 'plugin';
    if ((trigger.ownerPolicy?.transport ?? 'plugin') !== expectedTransport) {
      return { rejection: 'personal_transport_changed' };
    }
    const route = personalSubstituteInboundRoute(mode.personalSubstitute, evidence.chatType);
    if (!nativeDirect) {
      if (route === 'unavailable' || (evidence.bridge ? route !== 'plugin'
        : mode.personalSubstitute.transport === 'platform' && route !== 'bot-ws')) {
        return { rejection: 'personal_inbound_changed' };
      }
    }
    if ((mode.personalSubstitute.transport === 'platform' && !nativeDirect)
        && (trigger.target.appId || (!trigger.target.openId && !trigger.target.unionId))) {
      return { rejection: 'personal_owner_identity_required' };
    }
    if (!evidence.bridge && evidence.chatType === 'group' && !isSubstituteEnabledForChat(larkAppId, chatId)) {
      return { rejection: 'personal_gate_chat_disabled' };
    }
    const decision = evaluateGate({
      mode,
      chatType: evidence.chatType,
      chatId,
      chatIds: evidenceChatIds,
      bridge: evidence.bridge,
      sender: evidence.sender,
      text: evidence.gateText,
      targetMentioned: evidence.targetMentioned,
      addressesSomebodyElse: evidence.addressesSomebodyElse,
      knownOwnerEcho: evidenceMessageIds.some(messageId => evidenceChatIds.some(evidenceChatId =>
        isPersonalSubstituteOwnerMessage(larkAppId, evidenceChatId, messageId))),
      now: Date.now(),
      stewardSignature: bot.steward?.ownerSendSignature,
      hasAttachments: evidence.hasAttachments,
    });
    if (!decision.ok) {
      const senderExplicitlyBlocked = (!!evidence.sender.openId && mode.personalSubstitute.ignoredSenderOpenIds?.includes(evidence.sender.openId) === true)
        || mode.personalSubstitute.ignoreMentionsBetweenTargets === true;
      if (nativeGroup && ownerMatchesTarget && !senderExplicitlyBlocked
          && (source?.prefixedRequest === true || source?.externalPrefixedRequest === true)
          && decision.reason === 'sender_ignored' && !decision.explicitPrefix) {
        return { rejection: 'personal_policy_changed' };
      }
      return { rejection: `personal_gate_${decision.reason}` };
    }
    if (decision.ownerBang !== evidence.ownerBang) return { rejection: 'personal_policy_changed' };
    // The native-group owner exemption above trusts the ingress-verified
    // prefix evidence; require the live gate to still see that prefix.
    if (nativeGroup && ownerMatchesTarget
        && (source?.prefixedRequest === true || source?.externalPrefixedRequest === true)
        && !decision.explicitPrefix) {
      return { rejection: 'personal_policy_changed' };
    }
    if (personalBridgeInbound === true && !nativeDirect && evidence.chatType === 'group'
        && source?.prefixedRequest !== true && source?.replyPlan
        && decision.explicitPrefix && !decision.ownerBang && !!decision.promptText?.trim()
        && evidence.sender.senderType === 'user' && !evidence.hasAttachments && !source.forwarded
        && (source.external === false
          || (source.external === true && mode.personalSubstitute.allowExternal === true))) {
      legacyBridgeGroupPrefixProof = { external: source.external === true };
    }
  }
  if ((mode?.replyAsOwner === true || mode?.readOnlyTools === true)
    && !supportsSubstituteDelivery(bot, mode.readOnlyTools === true
      || trigger.personalEvidence?.bridge?.external === true)) {
    return { rejection: 'owner_reply_transcript_unsupported' };
  }
  return { legacyBridgeGroupPrefixProof };
}

export interface PersonalSubstituteTrustLaneDecision {
  rejection?: string;
  readOnly: boolean;
  guarded: boolean;
  sessionLane?: SubstituteTrigger['sessionLane'];
}

/** The second half of initial admission: live trust decides the exact process
 * privilege lane. A queued turn must match its persisted lane, never inherit a
 * worker from a previous policy. */
export function validatePersonalSubstituteTrustLane(args: {
  bot: BotConfig;
  chatId: string;
  trigger: SubstituteTrigger;
  mode: EffectiveSubstituteMode | undefined;
  trust: SubstituteReadOnlyTurnPolicy;
  requestedSessionLane?: SubstituteTrigger['sessionLane'];
}): PersonalSubstituteTrustLaneDecision {
  const { bot, chatId, trigger, mode, trust, requestedSessionLane } = args;
  if (mode?.personalSubstitute) {
    const evidence = trigger.personalEvidence;
    const source = evidence?.bridge;
    const nativeDirectSource = source?.nativeP2p === true || source?.nativeGroup === true;
    const evidenceSender = evidence?.sender;
    const ownerSender = !!evidenceSender && (nativeDirectSource
      ? personalSubstituteOwnerIdentityMatchesAnyTarget(mode.targets, evidenceSender)
      : isPersonalSubstituteOwnerSender(mode, evidenceSender));
    const colleagueAudience = !!evidence && isPersonalSubstituteNativeOwnerColleagueDm(mode, {
      chatType: evidence.chatType,
      chatId,
      sender: evidence.sender,
      bridge: source,
    });
    const admission = personalSubstituteTrustAdmission(mode.personalSubstitute, trust, {
      ownerSender,
      scene: evidence?.chatType,
      colleagueAudience,
    });
    if (!admission.allow) return { rejection: 'external_chat_disabled', readOnly: true, guarded: false };
    const readOnly = admission.readOnly || evidence?.ownerBang === true;
    const sessionLane = personalSubstituteSessionLaneForTurn(
      readOnly, mode.personalSubstitute, evidence?.chatType ?? 'group',
    );
    if (requestedSessionLane !== undefined && requestedSessionLane !== sessionLane) {
      return { rejection: 'personal_policy_changed', readOnly, guarded: sessionLane === 'guarded', sessionLane };
    }
    return { readOnly, guarded: sessionLane === 'guarded', sessionLane };
  }
  if (mode?.readOnlyTools === true) return { readOnly: true, guarded: bot.guestToolPolicy === 'guarded' };
  return { readOnly: false, guarded: false };
}

/** A blank capacity wake has no user turn or authored-request evidence. It only
 * reattaches a CLI, so it needs the live enablement check, not a synthetic user. */
export function personalSubstituteStillEnabled(
  larkAppId: string,
  chatType: 'group' | 'p2p' | undefined,
): boolean {
  const config = resolveEffectiveSubstituteMode(larkAppId)?.personalSubstitute;
  return !!config && (chatType === 'p2p' ? config.enableDm : config.enableGroup) !== false;
}

/** Revalidate the exact persisted turn with the SAME full decision used at
 * initial admission. Missing evidence from an older row fails closed. */
export function personalSubstituteStillAnswers(
  larkAppId: string,
  row: Pick<Session, 'chatId' | 'chatType' | 'replyTargets' | 'personalSubstituteSessionLane'>,
  turnId: string,
  asker: { openId?: string; unionId?: string },
): boolean {
  let bot: ReturnType<typeof getBot>;
  try { bot = getBot(larkAppId); } catch { return false; }
  const policy = row.replyTargets?.[turnId]?.substituteOwnerPolicy;
  if (!policy?.personalEvidence?.bridge || policy.personalEvidence.chatType !== row.chatType) return false;
  const evidence = policy.personalEvidence;
  const source = evidence.bridge;
  if (!source) return false;
  if ((asker.openId && evidence.sender.openId !== asker.openId)
    || (asker.unionId && evidence.sender.unionId !== asker.unionId)) return false;
  const trigger: SubstituteTrigger = {
    target: { ...policy.personalOwner },
    personalSubstitute: true,
    replyAsOwner: true,
    personalEvidence: evidence,
    ownerPolicy: policy,
    sessionLane: row.personalSubstituteSessionLane,
  };
  const mode = resolveEffectiveSubstituteMode(larkAppId);
  const result = validatePersonalSubstituteCurrentAdmission({
    larkAppId,
    bot: bot.config,
    chatId: row.chatId,
    personalBridgeInbound: true,
    trigger,
    mode,
  });
  if (result.rejection !== undefined) return false;
  const lane = validatePersonalSubstituteTrustLane({
    bot: bot.config,
    chatId: row.chatId,
    trigger,
    mode,
    trust: {
      external: source.external,
      trust: source.external ? 'external' : 'internal',
      source: 'im-user-bridge',
    },
    requestedSessionLane: row.personalSubstituteSessionLane,
  });
  return lane.rejection === undefined && lane.sessionLane === row.personalSubstituteSessionLane;
}
