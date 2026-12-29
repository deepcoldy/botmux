import { matchesPersonalPeer } from './personal-substitute-reply-plan.js';
import { boundOwner } from './guest-governance/identity.js';
import { getBot, type SubstituteModeConfig, type SubstituteTarget } from '../bot-registry.js';
import { readGlobalConfig } from '../global-config.js';
import type { PersonalSubstituteTurnEvidence } from '../types.js';
import { logger } from '../utils/logger.js';
import { normalizeOwnerSendSignature } from './owner-send-signature.js';
import { matchesPersonalSignature } from './personal-substitute-signature.js';
import { personalSubstituteInboundRoute, usesAllInternalGroups } from './personal-substitute-inbound-source.js';
import {
  DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE,
  DEFAULT_OWNER_COMMAND_PREFIXES,
  effectivePersonalSubstituteSceneTriggerPrefixes,
  effectivePersonalSubstituteTriggerPrefixes,
  hasFixedSelfChatSignature,
  requiresPersonalSubstitutePrefix,
  tieredForScene,
  personalSubstituteScopeRejection,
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
): EffectiveSubstituteMode | undefined {
  if (!isActivePersonalSubstitute(personal)) return legacy;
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
    disclosure: legacy?.disclosure ?? 'prefix',
    // The global block is authoritative for every exposed trigger/delivery
    // field. Only the target list inherits implicitly; migration copies the
    // remaining legacy fields explicitly so hidden per-bot rules cannot survive.
    replyAsOwner: true,
    readOnlyTools: personal!.tieredAccessEnabled === true || personal!.readOnlyTools !== false,
    replyMode: personal!.replyMode ?? 'quote',
    topicGroups: personal!.topicGroups !== false,
    topicActiveSessionTrigger: personal!.topicActiveSessionTrigger !== false,
    ...(personal!.disableControlCard !== undefined ? { disableControlCard: personal!.disableControlCard } : {}),
    ...(personal!.chatScope === 'allowlist' && personal!.chats?.length ? { chats: personal!.chats } : {}),
    ...(personal!.excludedChats?.length ? { excludedChats: personal!.excludedChats } : {}),
    ...(personal!.keywords?.length ? { keywords: personal!.keywords } : {}),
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
  let legacy: SubstituteModeConfig | undefined;
  // Callers already run inside the BotRegistry runtime; reuse its live entry.
  try { legacy = getBot(larkAppId).config.substituteMode; } catch { return undefined; }
  return composeEffectiveSubstituteMode(larkAppId, legacy, readGlobalConfig().personalSubstitute);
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
  if (config.tieredAccessEnabled || (config.transport === 'platform'
      && personalSubstituteInboundRoute(config, 'group') === 'plugin')) {
    return sender.senderType === 'user' && !!sender.openId && sender.openId === boundOwner(mode.targets);
  }
  return sender.isSelf === true || mode.targets.some(target => personalSubstituteTargetMatchesSender(target, sender));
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
 * count it as owner presence or let its body start another owner turn. */
export function isSignedPersonalSubstituteMessage(
  mode: EffectiveSubstituteMode | undefined,
  sender: PersonalSubstituteSenderIdentity,
  text: string,
  _stewardSignature?: string,
): boolean {
  if (!isPersonalSubstituteOwnerSender(mode, sender)) return false;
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

/** Reserve the same owner request on WS and the bridge. Only the bridge can
 * subsequently prove that this is an internal, directly authored message. */
export function matchUnifiedOwnerGroupQuestion(
  mode: EffectiveSubstituteMode | undefined, chatId: string, sender: PersonalSubstituteSenderIdentity, text: string,
): PersonalSubstitutePrefixMatch | undefined {
  const config = mode?.personalSubstitute;
  if (!mode || !config?.enabled || config.transport !== 'platform'
      || personalSubstituteInboundRoute(config, 'group') !== 'plugin'
      || config.enableGroup === false || (config.chatScope !== 'allowlist' && !usesAllInternalGroups(config))
      || personalSubstituteScopeRejection(config, 'group', chatId, [])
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

export function isPersonalSubstituteDutyActive(
  duty: PersonalSubstituteGlobalConfig['dutyMode'],
  now: number,
): boolean {
  return duty?.enabled === true && (duty.until === undefined || now < duty.until);
}

/** External evidence is deliberately independent of the optional internal
 * read-only preset: allowing external chats never unlocks cross-session reads.
 * Only authenticated owner identity can exempt an internal turn; callers must
 * pass ownerSender:false when that evidence is unavailable. */
export function personalSubstituteTrustAdmission(
  config: PersonalSubstituteGlobalConfig,
  trust: { external: boolean },
  options: { ownerSender: boolean; scene?: 'p2p' | 'group' },
): { allow: false } | { allow: true; readOnly: boolean } {
  if (config.allowExternal !== true && trust.external !== false) return { allow: false };
  return {
    allow: true,
    readOnly: trust.external || (!options.ownerSender && (tieredForScene(config, options.scene ?? 'group') || config.readOnlyTools !== false)),
  };
}

export type PersonalSubstituteGateReason =
  | 'ok'
  | 'disabled'
  | 'scene_disabled'
  | 'chat_blocked'
  | 'chat_not_allowed'
  | 'sender_ignored'
  | 'signed_owner_message'
  | 'mention_required'
  | 'outside_active_hours'
  | 'prefix_required'
  | 'keyword_miss'
  | 'manual_pause'
  | 'owner_presence_pause'
  | 'empty_prompt';

export interface PersonalSubstituteGateInput {
  mode: EffectivePersonalSubstituteMode;
  chatType: 'group' | 'p2p';
  chatId: string;
  /** Authenticated open/provider/preferred aliases for the same bridge chat. */
  chatIds?: readonly string[];
  bridge?: Pick<NonNullable<PersonalSubstituteTurnEvidence['bridge']>, 'external' | 'chatMode' | 'forwarded' | 'leadingMention' | 'selfMentionAfterPrefix' | 'ownerSelfChat' | 'p2pPeer' | 'nativeP2p' | 'unprefixedRequest'>;
  sender: PersonalSubstituteSenderIdentity;
  /** Routing text after leading Lark mentions have been removed. */
  text: string;
  /** Whether the current event explicitly mentions a configured target. */
  targetMentioned: boolean;
  /** Original body used by the legacy case-insensitive substring keyword rule. */
  keywordText?: string;
  /** Rich-text projection used only to recognize a quote-block signature. */
  signatureText?: string;
  /** Lark-aware caller projection; takes precedence over keywordText. */
  keywordMatched?: boolean;
  manualPaused: boolean;
  ownerSpokeAt?: number;
  now: number;
  stewardSignature?: string;
  /** Provider-returned owner message ID persisted by the successful send. */
  knownOwnerEcho?: boolean;
  hasAttachments?: boolean;
}

export interface PersonalSubstituteGateResult {
  ok: boolean;
  reason: PersonalSubstituteGateReason;
  /** Prefix-free model input, present only for an admitted personal turn. */
  promptText?: string;
  customPrompt?: string;
  explicitPrefix: boolean;
  dutyActive: boolean;
}

function denied(
  reason: PersonalSubstituteGateReason,
  explicitPrefix = false,
  dutyActive = false,
): PersonalSubstituteGateResult {
  return { ok: false, reason, explicitPrefix, dutyActive };
}

// Accept one or two full/half-width bangs. Reject longer runs even when spaced.
const OWNER_COMMAND_PREFIX = /^[!！](?:\s*[!！])?(?!\s*[!！])/u;

function acceptsOwnerPrefix(text: string, prefixes?: string[]): boolean {
  const bang = text.trimStart().match(OWNER_COMMAND_PREFIX)?.[0].replace(/\s/g, '');
  if (!bang) return false;
  const allowed: readonly string[] = prefixes ?? DEFAULT_OWNER_COMMAND_PREFIXES;
  // Mixed-width double bangs remain aliases when both variants are enabled.
  return allowed.includes(bang) || (bang.length === 2 && allowed.includes('!!') && allowed.includes('！！'));
}

/** Only the sole platform owner can address their own read-only substitute
 * with a leading bang. Recheck the app-scoped sender and chat at admission. */
export function matchesOwnerCommand(
  mode: EffectiveSubstituteMode | undefined, chatId: string, senderType: string | undefined,
  openId: string | undefined, text: string,
): boolean {
  const config = mode?.personalSubstitute;
  return !!mode && config?.transport === 'platform' && (config.tieredAccessEnabled || config.readOnlyTools !== false)
    && config.ownerCommandEnabled !== false
    && config.ownerCommandChats?.includes(chatId) === true
    && senderType === 'user' && !!openId && mode.targets.length === 1
    && mode.targets[0].openId === openId && !mode.targets[0].appId
    && acceptsOwnerPrefix(text, config.ownerCommandPrefixes);
}

/** Single runtime rule table shared by initial admission and the post-async
 * revalidation. Manual pause and the blocklist precede every relaxation. */
export function evaluatePersonalSubstituteGate(
  input: PersonalSubstituteGateInput,
): PersonalSubstituteGateResult {
  const { mode, sender } = input;
  const config = mode.personalSubstitute;
  if (!config.enabled || mode.replyAsOwner !== true || mode.targets.length === 0) return denied('disabled');
  const ownerPrefix = input.chatType === 'group' && input.bridge
    ? matchUnifiedOwnerGroupQuestion(mode, input.chatId, sender, input.text) : undefined;
  const selfChat = input.bridge?.ownerSelfChat;
  const humanDm = input.chatType === 'p2p' && config.dmScope === 'all_internal_human';
  const signature = (ownerPrefix || selfChat || humanDm) && normalizeOwnerSendSignature(
    config.ownerSendSignature ?? DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE,
  );
  // Echo suppression precedes every scene/scope/sender early return. A known or
  // signed AI answer must never become owner-presence evidence merely because
  // the operator disabled the scene or changed a filter before it arrived.
  if (input.knownOwnerEcho || (signature && input.text.includes(signature))
      || isSignedPersonalSubstituteMessage(mode, sender, input.signatureText ?? input.text, input.stewardSignature)) {
    return denied('signed_owner_message');
  }
  if (input.chatType === 'group' ? config.enableGroup === false : config.enableDm === false) {
    return denied('scene_disabled');
  }
  const chatIds = [...new Set([input.chatId, ...(input.chatIds ?? [])])];
  const matchesChat = (configured: readonly string[] | undefined) =>
    configured?.some(chatId => chatIds.includes(chatId)) === true;
  const scope = personalSubstituteScopeRejection(config, input.chatType, input.chatId, chatIds, !!selfChat);
  if (scope) return denied(scope);

  const senderOpenId = sender.openId;
  if (sender.senderType !== undefined && sender.senderType !== 'user') return denied('sender_ignored');
  if (senderOpenId && config.ignoredSenderOpenIds?.includes(senderOpenId)) return denied('sender_ignored');
  const ownerSender = isPersonalSubstituteOwnerSender(mode, sender);
  if (ownerSender && config.ignoreMentionsBetweenTargets === true) return denied('sender_ignored');

  // An owner-authored DM may be addressed to a colleague or Bot. Require
  // independent peer evidence, even for a trusted sender or an active duty.
  // Authenticated native direct-P2P has its own REST sender evidence instead of
  // plugin peer metadata; scope, sender, prefix, pause and trust checks still run.
  const nativeDirectP2p = input.chatType === 'p2p'
    && input.bridge?.nativeP2p === true && input.bridge.chatMode === 'direct';
  const ownerDm = input.chatType === 'p2p' && !nativeDirectP2p
    && config.transport === 'platform' && (ownerSender || sender.isSelf);
  const peer = input.bridge?.p2pPeer;
  if ((humanDm || peer) && !nativeDirectP2p) {
    const owner = boundOwner(mode.targets);
    if (input.chatType !== 'p2p' || input.bridge?.chatMode !== 'direct' || input.bridge.external !== false
        || input.bridge.forwarded || input.bridge.leadingMention || input.hasAttachments
        || sender.senderType !== 'user' || sender.isSelf !== !!selfChat || chatIds.some(id => id !== input.chatId)
        || config.transport !== 'platform' || personalSubstituteInboundRoute(config, 'p2p') !== 'plugin'
        || ((!selfChat || peer) && !matchesPersonalPeer(peer, input.chatId, senderOpenId, owner, !!selfChat))) {
      return denied('chat_not_allowed');
    }
  }
  if (ownerDm || selfChat) {
    if (!selfChat || input.chatType !== 'p2p' || input.bridge?.chatMode !== 'direct'
        || input.bridge.external !== false || input.bridge.forwarded || input.bridge.leadingMention || input.hasAttachments
        || config.transport !== 'platform' || personalSubstituteInboundRoute(config, 'p2p') !== 'plugin'
        || selfChat.chatId !== input.chatId || chatIds.some(id => id !== input.chatId)) return denied('chat_not_allowed');
    if (sender.senderType !== 'user' || !sender.isSelf || !senderOpenId
        || senderOpenId !== boundOwner(mode.targets) || selfChat.peerOpenId !== senderOpenId) return denied('sender_ignored');
  }

  const ownerCommand = input.chatType === 'group' && !input.targetMentioned
    && matchesOwnerCommand(mode, input.chatId, sender.senderType, sender.openId, input.text);
  const hours = config.activeHours;
  const alwaysOnGroup = input.chatType === 'group' && matchesChat(config.alwaysOnChats);
  if (hours?.enabled && !ownerCommand && !alwaysOnGroup) {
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
  const configuredPrefix = ownerPrefix ?? matchPersonalSubstitutePrefix(input.text, effectivePrefixes);
  const prefixRequired = requiresPersonalSubstitutePrefix(config, input.chatType);
  const platformPlugin = input.bridge && !input.bridge.nativeP2p && config.transport === 'platform'
    && personalSubstituteInboundRoute(config, input.chatType) === 'plugin';
  const bare = platformPlugin && !configuredPrefix && !ownerCommand;
  if (input.bridge?.unprefixedRequest && !bare) return denied('prefix_required');
  if (bare) {
    // A sender exemption, duty window or legacy reader without a synchronized
    // policy cannot grant this path. Recheck the live rule on queued turns.
    if (!input.bridge?.unprefixedRequest || prefixRequired || config.allowExternal
        || /^\/(ok|reject|cancel)(?:\s|$)/i.test(input.text.trim())) return denied('prefix_required');
    if (input.bridge.external !== false || input.bridge.forwarded || input.hasAttachments) return denied('chat_not_allowed');
    if (sender.senderType !== 'user' || !/^ou_[\w-]{1,125}$/.test(senderOpenId ?? '')
        || !boundOwner(mode.targets) || ownerSender !== !!selfChat) return denied('sender_ignored');
    if (input.chatType === 'p2p') {
      if ((!peer && !selfChat) || input.text.trimStart().startsWith('@')) return denied('chat_not_allowed');
      if (!selfChat && !tieredForScene(config, 'p2p') && config.readOnlyTools === false) return denied('disabled');
      if (selfChat && (!hasFixedSelfChatSignature(config) || input.text.trimStart().startsWith('/')
          || [config.pauseCommand, config.resumeCommand].includes(input.text.trim().toLowerCase()))) {
        return denied('sender_ignored');
      }
    } else if (!input.targetMentioned || !input.bridge.leadingMention) return denied('mention_required');
  }
  if ((selfChat || humanDm) && !bare && !configuredPrefix?.text) return denied('prefix_required');
  if (input.chatType === 'group' && input.bridge && (usesAllInternalGroups(config) || bare)) {
    // Unlisted groups require positive internal evidence and an authored
    // question even during duty hours or for otherwise trusted senders.
    if (input.bridge.external !== false || input.bridge.forwarded || input.hasAttachments
        || (input.bridge.chatMode !== 'group' && input.bridge.chatMode !== 'topic')) return denied('chat_not_allowed');
    if (sender.senderType !== 'user' || !senderOpenId || !boundOwner(mode.targets)) return denied('sender_ignored');
    if (!ownerSender && !config.tieredAccessEnabled && config.readOnlyTools === false) return denied('disabled');
    if (!bare && !configuredPrefix?.text) return denied('prefix_required');
    if (!input.targetMentioned && (!ownerPrefix || input.bridge.leadingMention)) return denied('mention_required');
  }
  const prefix = ownerCommand
    ? configuredPrefix ?? { text: input.text.trimStart().replace(OWNER_COMMAND_PREFIX, '').trim() }
    : configuredPrefix;
  const explicitPrefix = !!prefix;
  const dutyActive = isPersonalSubstituteDutyActive(config.dutyMode, input.now);
  const directOwnerQuestion = ownerPrefix && input.bridge?.external === false
    && (input.bridge.chatMode === 'group' || (input.bridge.chatMode === 'topic' && config.topicGroups !== false))
    && !input.bridge.forwarded && !input.bridge.leadingMention;
  if (ownerSender && effectivePrefixes.length === 0 && !ownerCommand && !bare) {
    return denied('sender_ignored', false, dutyActive);
  }
  if (input.chatType === 'group' && config.requireMention !== false && !input.targetMentioned
      && !ownerCommand && !directOwnerQuestion) {
    return denied('mention_required', explicitPrefix, dutyActive);
  }
  const trusted = !!senderOpenId && config.trustedSenderOpenIds?.includes(senderOpenId);
  const dutyPrefixBypass = input.chatType === 'group'
    ? dutyActive && config.dutyMode?.allowMentionWithoutPrefix === true && input.targetMentioned
    : dutyActive && config.dutyMode?.allowDmWithoutPrefix === true;
  if (prefixRequired && !prefix && !trusted && !dutyPrefixBypass) {
    return denied('prefix_required', false, dutyActive);
  }
  if (input.manualPaused) return denied('manual_pause', explicitPrefix, dutyActive);

  const pauseMinutes = config.ownerPresencePauseMinutes ?? 0;
  const presencePaused = pauseMinutes > 0 && input.ownerSpokeAt !== undefined
    && input.now >= input.ownerSpokeAt
    && input.now - input.ownerSpokeAt < pauseMinutes * 60_000;
  const explicitPresenceBypass = config.explicitPrefixBypassesPresencePause !== false
    && explicitPrefix && (input.chatType === 'p2p' || input.targetMentioned || directOwnerQuestion);
  if (presencePaused && !ownerCommand && !explicitPresenceBypass) {
    return denied('owner_presence_pause', explicitPrefix, dutyActive);
  }

  const keywords = config.keywords ?? [];
  const keywordText = platformPlugin && configuredPrefix ? configuredPrefix.text : input.keywordText ?? input.text;
  const keywordMatched = input.keywordMatched
    ?? keywords.some(keyword => keywordText.toLowerCase().includes(keyword.toLowerCase()));
  if (keywords.length > 0 && !keywordMatched) {
    return denied('keyword_miss', explicitPrefix, dutyActive);
  }
  let promptText = prefix?.text ?? input.text.trim();
  // All peer, sender, scope and keyword gates above inspect the original.
  // Only project out an authenticated self mention from the model view.
  const selfMention = selfChat && input.bridge?.selfMentionAfterPrefix;
  if (selfMention && configuredPrefix
      && promptText.startsWith(selfMention) && /^(?:\s|$)/u.test(promptText.slice(selfMention.length))) {
    promptText = promptText.slice(selfMention.length).trimStart();
  }
  if (!promptText && !input.hasAttachments) return denied('empty_prompt', explicitPrefix, dutyActive);
  return {
    ok: true,
    reason: 'ok',
    promptText,
    ...(config.customPrompt ? { customPrompt: config.customPrompt } : {}),
    explicitPrefix,
    dutyActive,
  };
}
