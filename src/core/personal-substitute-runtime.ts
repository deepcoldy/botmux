import { matchesPersonalOwnerColleaguePeer, matchesPersonalPeer } from './personal-substitute-reply-plan.js';
import { getBot, type BotConfig, type SubstituteModeConfig, type SubstituteTarget } from '../bot-registry.js';
import { applyGuestToolPolicyToPersonalSubstitute } from './guest-tool-policy.js';
import { readGlobalConfig } from '../global-config.js';
import type { PersonalSubstituteTurnEvidence } from '../types.js';
import { logger } from '../utils/logger.js';
import { normalizeOwnerSendSignature } from './owner-send-signature.js';
import { matchesPersonalSignature } from './personal-substitute-signature.js';
import { personalSubstituteInboundRoute, usesAllInternalGroups } from './personal-substitute-inbound-source.js';
import {
  DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE,
  boundOwner,
  effectivePersonalSubstituteSceneTriggerPrefixes,
  effectivePersonalSubstituteTriggerPrefixes,
  hasFixedSelfChatSignature,
  requiresPersonalSubstitutePrefix,
  ownerBangChatAllowed,
  personalSubstituteUniqueOwnerTarget,
  type PersonalSubstituteGlobalConfig,
} from './personal-substitute-config.js';

export interface EffectivePersonalSubstituteMode extends SubstituteModeConfig {
  /** Present only on the selected Bot while the machine-wide policy is active. */
  personalSubstitute: PersonalSubstituteGlobalConfig;
}

export type EffectiveSubstituteMode =
  | (SubstituteModeConfig & { personalSubstitute?: undefined })
  | EffectivePersonalSubstituteMode;

const warnedLegacyOwnerBots = new Set<string>();

export function isActivePersonalSubstitute(config: PersonalSubstituteGlobalConfig | undefined): boolean {
  return config?.enabled === true && !!config.targetBotAppId;
}

/** Pure policy composition, exported separately so cross-Bot mutual exclusion
 * can be tested without reading a real fleet or config.json. */
export function composeEffectiveSubstituteMode(
  larkAppId: string,
  legacy: SubstituteModeConfig | undefined,
  personal: PersonalSubstituteGlobalConfig | undefined,
  bot?: Pick<BotConfig, 'larkAppId' | 'guestToolPolicy' | 'legacyUniqueOwnerRequired'>,
): EffectiveSubstituteMode | undefined {
  personal = applyGuestToolPolicyToPersonalSubstitute(personal, bot ?? { larkAppId });
  if (!isActivePersonalSubstitute(personal)) {
    if (legacy && bot?.guestToolPolicy !== undefined) {
      return { ...legacy, readOnlyTools: bot.guestToolPolicy !== 'off' };
    }
    return legacy;
  }
  if (personal!.targetBotAppId !== larkAppId) {
    if (legacy?.replyAsOwner === true) {
      if (!warnedLegacyOwnerBots.has(larkAppId)) {
        warnedLegacyOwnerBots.add(larkAppId);
        logger.warn(`[personal-substitute:${larkAppId}] legacy replyAsOwner suppressed; machine-wide owner replies belong to ${personal!.targetBotAppId}`);
      }
      return { ...legacy, replyAsOwner: false };
    }
    return legacy;
  }

  const targets = personal!.targets !== undefined ? personal!.targets : legacy?.targets ?? [];
  if (targets.length === 0) {
    logger.warn(`[personal-substitute:${larkAppId}] enabled without a matchable target; owner replies stay disabled`);
    return legacy?.replyAsOwner === true ? { ...legacy, replyAsOwner: false } : legacy;
  }
  return {
    enabled: true,
    targets,
    // The machine-wide personal twin has no per-bot disclosure switch:
    // attribution is carried by the native send_as_user identity and the
    // owner signature. Never inherit a stale legacy substituteMode.disclosure
    // (e.g. "prefix" left on the target Bot's bots.json) into this path.
    disclosure: 'none',
    // The global block is authoritative for every exposed trigger/delivery
    // field. Only the target list inherits implicitly; migration copies the
    // remaining legacy fields explicitly so hidden per-bot rules cannot survive.
    replyAsOwner: true,
    readOnlyTools: personal!.readOnlyTools !== false,
    replyMode: personal!.replyMode ?? 'quote',
    ...(personal!.disableControlCard !== undefined ? { disableControlCard: personal!.disableControlCard } : {}),
    ...(personal!.ignoredSenderOpenIds?.length ? { ignoredSenderOpenIds: personal!.ignoredSenderOpenIds } : {}),
    ...(personal!.ignoreMentionsBetweenTargets !== undefined
      ? { ignoreMentionsBetweenTargets: personal!.ignoreMentionsBetweenTargets } : {}),
    ownerSendSignature: personal!.ownerSendSignature ?? DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE,
    personalSubstitute: personal!,
  };
}

/** Live machine-wide composition. global-config's snapshot/TTL and BotRegistry's
 * existing hot reload remain the only storage authorities. */
export function resolveEffectiveSubstituteMode(larkAppId: string): EffectiveSubstituteMode | undefined {
  let bot: BotConfig;
  // Callers already run inside the BotRegistry runtime; reuse its live entry.
  try { bot = getBot(larkAppId).config; } catch { return undefined; }
  return composeEffectiveSubstituteMode(larkAppId, bot.substituteMode, readGlobalConfig().personalSubstitute, bot);
}

/** Whether the substitute would still take a question it accepted earlier and has
 * not started: nobody turned it off or excluded the asker in the meantime. */
export function personalSubstituteStillAnswers(
  larkAppId: string,
  asker: { openId?: string; unionId?: string },
  chatType: 'group' | 'p2p' | undefined,
): boolean {
  const config = resolveEffectiveSubstituteMode(larkAppId)?.personalSubstitute;
  if (!config || (chatType === 'p2p' ? config.enableDm : config.enableGroup) === false) return false;
  return !config.ignoredSenderOpenIds?.some(id => id === asker.openId || id === asker.unionId);
}

export interface PersonalSubstituteSenderIdentity {
  openId?: string;
  userId?: string;
  unionId?: string;
  senderType?: string;
  /** Personal-bridge authenticated self identity; Bot WS events leave this absent. */
  isSelf?: boolean;
}

export function personalSubstituteTargetMatchesSender(
  target: SubstituteTarget,
  sender: PersonalSubstituteSenderIdentity,
): boolean {
  if (target.appId) return false;
  return Boolean(
    (target.openId && sender.openId === target.openId)
    || (target.userId && sender.userId === target.userId)
    || (target.unionId && sender.unionId === target.unionId)
  );
}

export function personalSubstituteTargetIsCurrent(
  canonical: { appId?: string; openId?: string; userId?: string; unionId?: string },
  targets: readonly SubstituteTarget[],
): boolean {
  return targets.some(target => target.appId
    ? !!canonical.appId && target.appId === canonical.appId
    : personalSubstituteTargetMatchesSender(target, canonical));
}

export function isPersonalSubstituteOwnerSender(
  mode: EffectiveSubstituteMode | undefined,
  sender: PersonalSubstituteSenderIdentity,
): boolean {
  if (!mode?.personalSubstitute) return false;
  const config = mode.personalSubstitute;
  if (config.legacyUniqueOwnerRequired === true || (config.transport === 'platform'
      && personalSubstituteInboundRoute(config, 'group') === 'plugin')) {
    return sender.senderType === 'user' && !!sender.openId && sender.openId === boundOwner(mode.targets);
  }
  return sender.isSelf === true || mode.targets.some(target => personalSubstituteTargetMatchesSender(target, sender));
}

/** Native REST evidence is authenticated against every configured owner ID.
 * Unlike the plugin/platform owner lane, it does not require an open_id when a
 * union_id/user_id match or the poller's contradiction-sanitized isSelf exists. */
export function isPersonalSubstituteNativeOwnerSender(
  mode: EffectiveSubstituteMode | undefined,
  sender: PersonalSubstituteSenderIdentity,
): boolean {
  if (!mode?.personalSubstitute || sender.senderType !== 'user') return false;
  const canonical = personalSubstituteUniqueOwnerTarget(mode.targets);
  if (!canonical) return false;
  if (personalSubstituteOwnerIdentityConflict(mode.targets, sender)) return false;
  return !!personalSubstituteOwnerTargetMatch(mode.targets, sender)
    || sender.isSelf === true;
}

export function personalSubstituteOwnerTargetMatch(
  targets: readonly SubstituteTarget[],
  identity: PersonalSubstituteSenderIdentity,
): SubstituteTarget | undefined {
  const openId = identity.openId?.trim();
  const userId = identity.userId?.trim();
  const unionId = identity.unionId?.trim();
  if (!openId && !userId && !unionId) return undefined;
  const canonical = personalSubstituteUniqueOwnerTarget(targets);
  if (!canonical) return undefined;

  let compared = 0;
  let mismatched = false;
  const compare = (value: string | undefined, targetValue: string | undefined): void => {
    if (!value || !targetValue) return;
    compared += 1;
    if (value !== targetValue) mismatched = true;
  };
  compare(openId, canonical.openId?.trim());
  compare(userId, canonical.userId?.trim());
  compare(unionId, canonical.unionId?.trim());
  return compared > 0 && !mismatched ? canonical : undefined;
}

/** Resolve a native sender's open_id without ever copying it from the peer.
 * Existing sender IDs pass through unchanged; a missing open_id is recoverable
 * only when all supplied aliases match the canonical owner whose open_id is
 * also attested by the provider peer. Guests and conflicting aliases stay closed. */
export function resolveNativePersonalSubstituteSenderOpenId(
  targets: readonly SubstituteTarget[],
  sender: PersonalSubstituteSenderIdentity,
  peerOpenId?: string,
): string | undefined {
  const direct = sender.openId?.trim();
  if (direct) return direct;
  const matchedOwner = personalSubstituteOwnerTargetMatch(targets, sender);
  return matchedOwner?.openId && matchedOwner.openId === peerOpenId ? matchedOwner.openId : undefined;
}

/**
 * True when the identity is fully consistent with at least one configured
 * human target. Unlike `personalSubstituteOwnerIdentityConflict`, an unrelated
 * guest identity returns false rather than being treated as a conflict.
 */
export function personalSubstituteOwnerIdentityMatchesAnyTarget(
  targets: readonly SubstituteTarget[],
  identity: PersonalSubstituteSenderIdentity,
): boolean {
  return !!personalSubstituteOwnerTargetMatch(targets, identity);
}

/**
 * True when a sender supplies one owner ID that matches a configured target and
 * another comparable owner ID that conflicts. An unrelated colleague whose IDs
 * match no target is not an identity conflict and must remain evaluable as a
 * normal guest.
 */
export function personalSubstituteOwnerIdentityConflict(
  targets: readonly SubstituteTarget[],
  identity: PersonalSubstituteSenderIdentity,
): boolean {
  const openId = identity.openId?.trim();
  const userId = identity.userId?.trim();
  const unionId = identity.unionId?.trim();
  if (!openId && !userId && !unionId) return false;

  let matched = false;
  let mismatched = false;
  const compare = (value: string | undefined, targetValue: string | undefined): void => {
    if (!value || !targetValue) return;
    if (value === targetValue) matched = true;
    else mismatched = true;
  };
  // Check every alias record instead of stopping at the first fully matching
  // record: a clean open_id alias must not mask a conflicting user/union ID.
  for (const target of targets) {
    compare(openId, target.openId?.trim());
    compare(userId, target.userId?.trim());
    compare(unionId, target.unionId?.trim());
  }
  return matched && mismatched;
}

function escapeSignatureRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Match the legacy plain suffix and the blockquote projection emitted by
 * post messages. The routing extractor joins paragraphs without separators, so
 * the quote marker itself can be the only boundary before the signature. */
export function hasOwnerSendSignatureSuffix(text: string, signature: string): boolean {
  const normalized = normalizeOwnerSendSignature(signature);
  if (!normalized) return false;
  const trimmed = text.trimEnd();
  if (trimmed === normalized || trimmed.endsWith(`\n${normalized}`)) return true;
  const lines = normalized.split('\n').map(line => escapeSignatureRegExp(line));
  const quoted = lines
    .map((line, index) => `${index === 0 ? '(?:^|\\r?\\n)?' : '(?:\\r?\\n)?'}>\\s*${line}`)
    .join('');
  return new RegExp(`${quoted}$`).test(trimmed);
}

/** Owner-bridge output is observed again as a user message on Lark. A configured
 * trailing signature is transport evidence for this exact output shape; never
 * let its body start another owner turn. */
export function isSignedPersonalSubstituteMessage(
  mode: EffectiveSubstituteMode | undefined,
  sender: PersonalSubstituteSenderIdentity,
  text: string,
  _stewardSignature?: string,
): boolean {
  if (!isPersonalSubstituteOwnerSender(mode, sender)
      && !personalSubstituteOwnerIdentityMatchesAnyTarget(mode?.targets ?? [], sender)) return false;
  const signature = normalizeOwnerSendSignature(
    mode?.personalSubstitute?.ownerSendSignature ?? DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE,
  );
  return hasOwnerSendSignatureSuffix(text, signature)
    || matchesPersonalSignature(text, signature);
}

export interface PersonalSubstitutePrefixMatch {
  prefix: string;
  text: string;
}

/** Match a complete leading token, not a substring: `/ai` must not capture
 * `/aix`, `/ai-pause`, or a built-in command with the same leading bytes. */
export function matchPersonalSubstitutePrefix(
  rawText: string,
  configuredPrefixes?: string[],
): PersonalSubstitutePrefixMatch | undefined {
  const text = rawText.trimStart();
  const prefixes = effectivePersonalSubstituteTriggerPrefixes({ triggerPrefixes: configuredPrefixes });
  for (const prefix of [...prefixes].sort((a, b) => b.length - a.length)) {
    if (!text.toLowerCase().startsWith(prefix.toLowerCase())) continue;
    const rest = text.slice(prefix.length);
    if (rest && !/^\s/u.test(rest)) continue;
    return { prefix, text: rest.trimStart() };
  }
  return undefined;
}

export function matchOwnerBang(
  mode: EffectiveSubstituteMode | undefined, chatId: string, sender: PersonalSubstituteSenderIdentity, text: string,
): PersonalSubstitutePrefixMatch | undefined {
  if (!mode?.personalSubstitute || !ownerBangChatAllowed(mode.personalSubstitute, chatId)
      || sender.senderType !== 'user' || !sender.openId || sender.openId !== boundOwner(mode.targets)) return;
  const trimmed = text.trimStart();
  const prefix = trimmed.match(/^[!！](?:\s*[!！])?(?!\s*[!！])/u)?.[0];
  if (!prefix) return;
  return { prefix, text: trimmed.slice(prefix.length).trimStart() };
}

/** Reserve the same owner request on WS and the bridge. Only the bridge can
 * subsequently prove that this is an internal, directly authored message. */
export function matchUnifiedOwnerGroupQuestion(
  mode: EffectiveSubstituteMode | undefined, _chatId: string, sender: PersonalSubstituteSenderIdentity, text: string,
): PersonalSubstitutePrefixMatch | undefined {
  const config = mode?.personalSubstitute;
  if (!mode || !config?.enabled || config.transport !== 'platform'
      || personalSubstituteInboundRoute(config, 'group') !== 'plugin'
      || config.enableGroup === false || !usesAllInternalGroups(config)
      || sender.senderType !== 'user' || !sender.openId || sender.openId !== boundOwner(mode.targets)) return;
  const match = matchPersonalSubstitutePrefix(text.trimEnd(), effectivePersonalSubstituteSceneTriggerPrefixes(config, 'group'));
  return match?.text ? match : undefined;
}

/** Group policy with the @mention requirement explicitly disabled and an
 * explicitly empty prefix list: every supported message is a mentionless
 * personal-substitute candidate. A missing triggerPrefixes field keeps the
 * legacy defaults and therefore never enters this mode. Admission is still
 * decided by {@link evaluatePersonalSubstituteGate}; callers must hard-silence
 * a rejected candidate instead of letting it fall through to ordinary Bot
 * routing (parity with an explicit prefix candidate). */
export function isUnprefixedMentionlessCandidate(
  config: Pick<PersonalSubstituteGlobalConfig, 'requireMention' | 'enableGroup' | 'triggerPrefixes' | 'groupTriggerPrefixes'>,
): boolean {
  return config.requireMention === false
    && config.enableGroup !== false
    && effectivePersonalSubstituteSceneTriggerPrefixes(config, 'group').length === 0
    && (config.groupTriggerPrefixes !== undefined || Array.isArray(config.triggerPrefixes));
}

/** External evidence is deliberately independent of the optional internal
 * read-only preset: allowing external chats never unlocks cross-session reads.
 * Only authenticated owner identity can exempt an internal turn; callers must
 * pass ownerSender:false when that evidence is unavailable. */
export function personalSubstituteTrustAdmission(
  config: PersonalSubstituteGlobalConfig,
  trust: { external: boolean },
  options: { ownerSender: boolean; scene?: 'p2p' | 'group'; colleagueAudience?: boolean },
): { allow: false } | { allow: true; readOnly: boolean } {
  if (config.allowExternal !== true && trust.external !== false) return { allow: false };
  return {
    allow: true,
    // An owner-authored request in a colleague DM is still owner-authenticated,
    // but its answer is visible to that colleague. Audience, not sender alone,
    // therefore pins the turn to the read-only lane even when guests are
    // otherwise unrestricted.
    readOnly: options.colleagueAudience === true
      || trust.external || (!options.ownerSender && config.readOnlyTools !== false),
  };
}

export type PersonalSubstituteGateReason =
  | 'ok'
  | 'disabled'
  | 'scene_disabled'
  | 'chat_not_allowed'
  | 'sender_ignored'
  | 'signed_owner_message'
  | 'mention_required'
  | 'outside_active_hours'
  | 'prefix_required'
  | 'empty_prompt';

export interface PersonalSubstituteGateInput {
  mode: EffectivePersonalSubstituteMode;
  chatType: 'group' | 'p2p';
  chatId: string;
  /** Authenticated open/provider/preferred aliases for the same bridge chat. */
  chatIds?: readonly string[];
  bridge?: Pick<NonNullable<PersonalSubstituteTurnEvidence['bridge']>, 'external' | 'chatMode' | 'forwarded' | 'leadingMention' | 'selfMentionAfterPrefix' | 'ownerSelfChat' | 'p2pPeer' | 'nativeP2p' | 'nativeGroup' | 'unprefixedRequest' | 'prefixedRequest'>;
  sender: PersonalSubstituteSenderIdentity;
  /** Routing text after leading Lark mentions have been removed. */
  text: string;
  /** Whether the current event explicitly mentions a configured target. */
  targetMentioned: boolean;
  /** Rich-text projection used only to recognize a quote-block signature. */
  signatureText?: string;
  now: number;
  stewardSignature?: string;
  /** Provider-returned owner message ID persisted by the successful send. */
  knownOwnerEcho?: boolean;
  hasAttachments?: boolean;
}

export interface PersonalSubstituteGateResult {
  ownerBang?: true;
  ok: boolean;
  reason: PersonalSubstituteGateReason;
  /** Prefix-free model input, present only for an admitted personal turn. */
  promptText?: string;
  customPrompt?: string;
  explicitPrefix: boolean;
}

/** Host-only native evidence for an owner deliberately invoking the substitute
 * in an internal colleague DM. Generic bridge wire cannot construct this shape:
 * its p2pPeer parser requires the sender to be the peer. Requiring the owner's
 * app-scoped open_id here also keeps alias-only/isSelf-only guesses closed. */
export function isPersonalSubstituteNativeOwnerColleagueDm(
  mode: EffectivePersonalSubstituteMode,
  input: Pick<PersonalSubstituteGateInput, 'chatType' | 'chatId' | 'sender' | 'bridge'>,
): boolean {
  const { sender, bridge } = input;
  const peer = bridge?.p2pPeer;
  const ownerOpenId = boundOwner(mode.targets);
  return input.chatType === 'p2p' && bridge?.nativeP2p === true && bridge.chatMode === 'direct'
    && bridge.external === false && !bridge.ownerSelfChat
    && sender.senderType === 'user' && sender.isSelf === true
    && !!ownerOpenId && sender.openId === ownerOpenId
    && personalSubstituteOwnerIdentityMatchesAnyTarget(mode.targets, sender)
    && matchesPersonalOwnerColleaguePeer(peer, input.chatId, sender.openId, ownerOpenId);
}

function denied(
  reason: PersonalSubstituteGateReason,
  explicitPrefix = false,
): PersonalSubstituteGateResult {
  return { ok: false, reason, explicitPrefix };
}

/** Single runtime rule table shared by initial admission and the post-async
 * revalidation. Sender and scene restrictions precede every relaxation. */
export function evaluatePersonalSubstituteGate(
  input: PersonalSubstituteGateInput,
): PersonalSubstituteGateResult {
  const { mode, sender } = input;
  const config = mode.personalSubstitute;
  if (!config.enabled || mode.replyAsOwner !== true || mode.targets.length === 0) return denied('disabled');
  const bang = input.chatType === 'group' && !input.bridge && !input.targetMentioned
    ? matchOwnerBang(mode, input.chatId, sender, input.text) : undefined;
  const ownerPrefix = input.chatType === 'group' && input.bridge
    ? matchUnifiedOwnerGroupQuestion(mode, input.chatId, sender, input.text) : undefined;
  const selfChat = input.bridge?.ownerSelfChat;
  const humanDm = input.chatType === 'p2p' && config.enableDm !== false;
  const signature = (ownerPrefix || selfChat || humanDm) && normalizeOwnerSendSignature(
    config.ownerSendSignature ?? DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE,
  );
  // Echo suppression precedes every scene/sender early return. A known or
  // signed AI answer must never become owner evidence merely because the
  // operator disabled the scene or changed a filter before it arrived.
  if (input.knownOwnerEcho || (signature && input.text.includes(signature))
      || isSignedPersonalSubstituteMessage(mode, sender, input.signatureText ?? input.text, input.stewardSignature)) {
    return denied('signed_owner_message');
  }
  if (input.chatType === 'group' ? config.enableGroup === false : config.enableDm === false) {
    return denied('scene_disabled');
  }
  const chatIds = [...new Set([input.chatId, ...(input.chatIds ?? [])])];

  const senderOpenId = sender.openId;
  if (sender.senderType !== undefined && sender.senderType !== 'user') return denied('sender_ignored');
  const matchedOwnerTarget = personalSubstituteOwnerTargetMatch(mode.targets, sender);
  const ignoredIdentityValues = [
    senderOpenId,
    sender.userId,
    sender.unionId,
    matchedOwnerTarget?.openId,
    matchedOwnerTarget?.userId,
    matchedOwnerTarget?.unionId,
  ].filter((value): value is string => !!value);
  if (ignoredIdentityValues.some(id => config.ignoredSenderOpenIds?.includes(id))) {
    return denied('sender_ignored');
  }
  if (personalSubstituteOwnerIdentityConflict(mode.targets, sender)) {
    return denied('sender_ignored');
  }
  const nativeGroupOwnerSender = input.bridge?.nativeGroup === true
    && personalSubstituteOwnerIdentityMatchesAnyTarget(mode.targets, sender);
  const ownerSender = isPersonalSubstituteOwnerSender(mode, sender)
    || nativeGroupOwnerSender;
  if (ownerSender && config.ignoreMentionsBetweenTargets === true) return denied('sender_ignored');

  // An owner-authored DM may be addressed to a colleague or Bot. Require
  // independent peer evidence, even for a trusted sender. Native reads
  // authenticate the peer from user-token chat metadata and check it after
  // prefix handling so ordinary owner speech still counts as presence.
  const nativeDirectP2p = input.chatType === 'p2p'
    && input.bridge?.nativeP2p === true && input.bridge.chatMode === 'direct';
  const nativeOwnerDm = nativeDirectP2p && isPersonalSubstituteNativeOwnerSender(mode, sender);
  const ownerDm = input.chatType === 'p2p' && !nativeDirectP2p
    && config.transport === 'platform' && (ownerSender || sender.isSelf);
  const peer = input.bridge?.p2pPeer;
  if ((humanDm || peer) && !nativeDirectP2p) {
    const owner = boundOwner(mode.targets);
    const external = input.bridge?.external;
    if (input.chatType !== 'p2p' || input.bridge?.chatMode !== 'direct'
        || (external !== false && external !== true)
        || input.bridge.forwarded || input.bridge.leadingMention || input.hasAttachments
        || sender.senderType !== 'user' || sender.isSelf !== !!selfChat || chatIds.some(id => id !== input.chatId)
        || config.transport !== 'platform' || personalSubstituteInboundRoute(config, 'p2p') !== 'plugin'
        || ((!selfChat || peer) && !matchesPersonalPeer(peer, input.chatId, senderOpenId, owner, !!selfChat, {
          external: external === true, allowExternal: config.allowExternal === true,
        }))) {
      return denied('chat_not_allowed');
    }
  }
  if (!nativeDirectP2p && (ownerDm || selfChat)) {
    if (!selfChat || input.chatType !== 'p2p' || input.bridge?.chatMode !== 'direct'
        || input.bridge.external !== false || input.bridge.forwarded || input.bridge.leadingMention || input.hasAttachments
        || config.transport !== 'platform' || personalSubstituteInboundRoute(config, 'p2p') !== 'plugin'
        || selfChat.chatId !== input.chatId || chatIds.some(id => id !== input.chatId)) return denied('chat_not_allowed');
    if (sender.senderType !== 'user' || !sender.isSelf || !senderOpenId
        || senderOpenId !== boundOwner(mode.targets) || selfChat.peerOpenId !== senderOpenId) return denied('sender_ignored');
  }

  const hours = config.activeHours;
  if (hours?.enabled && !bang) {
    // Use the gate clock for both initial admission and queued work, independent of host TZ.
    const beijing = new Date(input.now + 8 * 60 * 60 * 1000);
    const weekend = hours.weekendAllDay && [0, 6].includes(beijing.getUTCDay());
    const local = beijing.toISOString().slice(11, 16);
    const active = [hours, ...(hours.additional ?? [])].some(({ start, end }) =>
      start > end ? local >= start || local < end : local >= start && local < end);
    if (!weekend && !active) return denied('outside_active_hours');
  }
  // An explicit empty list disables prefix matching; a missing field keeps the
  // legacy defaults. group/dmRequirePrefix are preferences that only apply
  // while at least one trigger prefix is configured.
  const effectivePrefixes = effectivePersonalSubstituteSceneTriggerPrefixes(config, input.chatType);
  const ordinary = ownerPrefix ?? matchPersonalSubstitutePrefix(input.text, effectivePrefixes);
  const configuredPrefix = bang && (!ordinary || bang.prefix.length > ordinary.prefix.length) ? bang : ordinary;
  const prefixRequired = requiresPersonalSubstitutePrefix(config, input.chatType);
  const platformPlugin = input.bridge && !input.bridge.nativeP2p && !input.bridge.nativeGroup
    && config.transport === 'platform'
    && personalSubstituteInboundRoute(config, input.chatType) === 'plugin';
  const bare = platformPlugin && !configuredPrefix;
  if (input.bridge?.unprefixedRequest && !bare) return denied('prefix_required');
  if (bare) {
    // A sender exemption or legacy reader without a synchronized policy cannot
    // grant this path. Recheck the live rule on queued turns.
    if (!input.bridge?.unprefixedRequest || prefixRequired || config.allowExternal) return denied('prefix_required');
    if (input.bridge.external !== false || input.bridge.forwarded || input.hasAttachments) return denied('chat_not_allowed');
    if (sender.senderType !== 'user' || !/^ou_[\w-]{1,125}$/.test(senderOpenId ?? '')
        || !boundOwner(mode.targets) || ownerSender !== !!selfChat
        || (input.chatType === 'group' && sender.isSelf === true)) return denied('sender_ignored');
    if (input.chatType === 'p2p') {
      if ((!peer && !selfChat) || input.text.trimStart().startsWith('@')) return denied('chat_not_allowed');
      if (!selfChat && config.readOnlyTools === false) return denied('disabled');
      if (selfChat && (!hasFixedSelfChatSignature(config) || input.text.trimStart().startsWith('/'))) {
        return denied('sender_ignored');
      }
    } else if (!input.targetMentioned || !input.bridge.leadingMention) return denied('mention_required');
  }
  // Every bridge group must be an authored, directly executable text request.
  // Prefix-proof generation excludes forwarded and attachment-bearing input;
  // reject both here for native and generic groups alike instead of starting a
  // model turn whose answer cannot pass the final owner-send proof boundary.
  if (input.chatType === 'group' && input.bridge && (input.bridge.forwarded || input.hasAttachments)) {
    return denied('chat_not_allowed');
  }
  // Only Bot WebSocket intake proves that the target Bot is in the group. Native
  // polling and generic plugin bridges cannot make that proof, so their group
  // turns always need a currently valid prefix with a non-empty prompt. Neither
  // groupRequirePrefix=false nor trustedSenderOpenIds can relax this boundary;
  // an explicitly empty prefix list therefore fails closed.
  if (input.chatType === 'group' && input.bridge && !configuredPrefix?.text) {
    return denied('prefix_required');
  }
  // Native P2P observes ordinary owner/colleague conversations. Only an
  // authenticated plugin question can be exempt from the explicit prefix.
  if ((selfChat || humanDm || nativeOwnerDm) && !bare && !configuredPrefix?.text) return denied('prefix_required');
  // Plugin bare admission never weakens native peer proof. Keep the native check
  // after prefix handling so ordinary owner speech still counts as presence.
  // A user/union-only owner may recover open_id only from the canonical owner
  // target that matches every supplied sender ID and the provider-verified peer.
  // Never copy peer.openId directly: guests and contradictory aliases stay closed.
  const nativeOwnerColleagueDm = isPersonalSubstituteNativeOwnerColleagueDm(mode, input);
  const nativePeerSenderOpenId = nativeOwnerColleagueDm ? senderOpenId : nativeDirectP2p
    ? resolveNativePersonalSubstituteSenderOpenId(mode.targets, sender, peer?.peerOpenId) : senderOpenId;
  if (nativeDirectP2p && (input.bridge?.external !== false || input.bridge.forwarded
      || input.bridge.leadingMention || input.hasAttachments || sender.senderType !== 'user'
      || chatIds.some(id => id !== input.chatId)
      || (!nativeOwnerColleagueDm && (sender.isSelf !== !!selfChat
        || (selfChat && (selfChat.chatId !== input.chatId || selfChat.peerOpenId !== nativePeerSenderOpenId))
        || !matchesPersonalPeer(peer, input.chatId, nativePeerSenderOpenId, boundOwner(mode.targets), !!selfChat))))) {
    return denied('sender_ignored');
  }
  if (input.chatType === 'group' && input.bridge && (usesAllInternalGroups(config) || bare)) {
    // Unlisted groups require positive internal evidence and an authored
    // question, including for otherwise trusted senders.
    if (input.bridge.external !== false || input.bridge.forwarded || input.hasAttachments
        || (input.bridge.chatMode !== 'group' && input.bridge.chatMode !== 'topic')) return denied('chat_not_allowed');
    const nativeGroupOwner = input.bridge?.nativeGroup === true && nativeGroupOwnerSender;
    const uniqueOwner = personalSubstituteUniqueOwnerTarget(mode.targets);
    const stableSenderId = senderOpenId || sender.userId || sender.unionId;
    if (sender.senderType !== 'user'
        || (!stableSenderId && !nativeGroupOwner)
        || (!uniqueOwner && !nativeGroupOwner)) {
      return denied('sender_ignored');
    }
    if (!ownerSender && config.readOnlyTools === false) return denied('disabled');
    // Frozen prefixed evidence reaches the daemon consistency check below.
    // Initial native bare copies lack that evidence and still yield to a plugin.
    if (!bare && !configuredPrefix?.text && input.bridge?.prefixedRequest !== true) return denied('prefix_required');
    // requireMention alone decides whether a group without the Bot needs the
    // mention, in every inbound mode; the shared check below applies it. Opening
    // with somebody else's mention still addresses that person, not the target.
    if (!input.targetMentioned && (input.bridge.leadingMention
        || (!ownerPrefix && input.bridge.nativeGroup !== true))) return denied('mention_required');
  }
  const prefix = configuredPrefix;
  const explicitPrefix = !!prefix;
  const directOwnerQuestion = ownerPrefix && input.bridge?.external === false
    && (input.bridge.chatMode === 'group' || input.bridge.chatMode === 'topic')
    && !input.bridge.forwarded && !input.bridge.leadingMention
    // Native REST group intake has no synchronized plugin owner-prefix proof,
    // so the owner follows requireMention there like everybody else.
    && input.bridge.nativeGroup !== true;
  const nativeOwnerGroup = input.chatType === 'group' && input.bridge?.nativeGroup === true
    && isPersonalSubstituteNativeOwnerSender(mode, sender);
  if ((ownerSender || nativeOwnerGroup) && effectivePrefixes.length === 0 && !bare && !bang) {
    return denied('sender_ignored');
  }
  if (input.chatType === 'group' && config.requireMention !== false && !input.targetMentioned
      && !directOwnerQuestion && !bang) {
    return denied('mention_required', explicitPrefix);
  }
  const trusted = !!senderOpenId && config.trustedSenderOpenIds?.includes(senderOpenId);
  if (prefixRequired && !prefix && !trusted) {
    return denied('prefix_required');
  }
  // In non-self-chat bridged groups, unprefixed owner speech is ordinary human
  // conversation, never a substitute trigger — even when groupRequirePrefix is
  // false or the owner is in trustedSenderOpenIds.
  if ((ownerSender || nativeOwnerGroup) && !bare && !bang
      && input.chatType === 'group' && !!input.bridge && !selfChat && !configuredPrefix) {
    return denied('sender_ignored');
  }

  let promptText = prefix?.text ?? input.text.trim();
  // All peer and sender gates above inspect the original. Only project out an
  // authenticated self mention from the model view.
  const selfMention = selfChat && input.bridge?.selfMentionAfterPrefix;
  if (selfMention && configuredPrefix
      && promptText.startsWith(selfMention) && /^(?:\s|$)/u.test(promptText.slice(selfMention.length))) {
    promptText = promptText.slice(selfMention.length).trimStart();
  }
  if (!promptText && !input.hasAttachments) return denied('empty_prompt', explicitPrefix);
  return {
    ok: true,
    reason: 'ok',
    ...(bang ? { ownerBang: true as const } : {}),
    promptText,
    ...(config.customPrompt ? { customPrompt: config.customPrompt } : {}),
    explicitPrefix,
  };
}
