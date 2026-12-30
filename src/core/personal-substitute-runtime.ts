import { matchesPersonalPeer } from './personal-substitute-reply-plan.js';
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
  personalSubstituteNativeGroupActive,
  personalSubstituteNativeP2pOwner,
  requiresPersonalSubstitutePrefix,
  ownerBangChatAllowed,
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
  let bot: BotConfig;
  // Callers already run inside the BotRegistry runtime; reuse its live entry.
  try { bot = getBot(larkAppId).config; } catch { return undefined; }
  return composeEffectiveSubstituteMode(larkAppId, bot.substituteMode, readGlobalConfig().personalSubstitute, bot);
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
  return !!mode?.personalSubstitute && sender.senderType === 'user'
    && (sender.isSelf === true || mode.targets.some(target => personalSubstituteTargetMatchesSender(target, sender)));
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
  const openId = identity.openId?.trim();
  const userId = identity.userId?.trim();
  const unionId = identity.unionId?.trim();
  if (!openId && !userId && !unionId) return false;
  return targets.some(target => {
    if (target.appId) return false;
    let compared = 0;
    let matched = 0;
    const compare = (value: string | undefined, targetValue: string | undefined): void => {
      if (!value || !targetValue) return;
      compared += 1;
      if (value === targetValue) matched += 1;
    };
    compare(openId, target.openId?.trim());
    compare(userId, target.userId?.trim());
    compare(unionId, target.unionId?.trim());
    return compared > 0 && matched === compared;
  });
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

  let partialMatch = false;
  for (const target of targets.filter(item => !item.appId)) {
    let compared = 0;
    let mismatched = 0;
    let matched = 0;
    const compare = (value: string | undefined, targetValue: string | undefined): void => {
      if (!value || !targetValue) return;
      compared += 1;
      if (value === targetValue) matched += 1;
      else mismatched += 1;
    };
    compare(openId, target.openId?.trim());
    compare(userId, target.userId?.trim());
    compare(unionId, target.unionId?.trim());
    if (compared > 0 && mismatched === 0 && matched > 0) return false;
    if (compared > 0 && matched > 0 && mismatched > 0) partialMatch = true;
  }
  return partialMatch;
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

/** Match an explicit owner prefix question in a Bot-less native group across
 * both allowlist and broad scopes, regardless of whether inboundTransport is
 * omitted (default pure native) or auto. */
function matchNativeGroupOwnerQuestion(
  mode: EffectivePersonalSubstituteMode,
  chatId: string,
  chatIds: readonly string[],
  sender: PersonalSubstituteSenderIdentity,
  text: string,
): PersonalSubstitutePrefixMatch | undefined {
  const config = mode.personalSubstitute;
  if (!personalSubstituteNativeGroupActive(config)
      || personalSubstituteScopeRejection(config, 'group', chatId, chatIds)
      || sender.senderType !== 'user'
      || personalSubstituteOwnerIdentityConflict(mode.targets, sender)) return;
  const nativeOwner = personalSubstituteNativeP2pOwner({ targets: mode.targets });
  if (!nativeOwner?.openId) return;
  if (!isPersonalSubstituteNativeOwnerSender(mode, sender)) return;
  if (sender.openId && sender.openId !== nativeOwner.openId) return;
  const prefixes = effectivePersonalSubstituteSceneTriggerPrefixes(config, 'group');
  if (prefixes.length === 0) return;
  const match = matchPersonalSubstitutePrefix(text.trimEnd(), prefixes);
  return match?.text ? match : undefined;
}

/** Strip verified target `@name` tags immediately following a matched prefix.
 * Only structured Feishu mentions passed via `targetMentionNames` are stripped;
 * plain hand-typed `@name` text without a verified mention is untouched. */
function stripLeadingVerifiedTargetMentions(text: string, names?: readonly string[]): string {
  if (!names?.length) return text;
  const sorted = [...new Set(names.map(name => name.trim()).filter(Boolean))]
    .sort((a, b) => b.length - a.length);
  if (sorted.length === 0) return text;
  let current = text.trimStart();
  const maxStrips = Math.max(sorted.length * 2, 16);
  for (let i = 0; i < maxStrips && current.startsWith('@'); i += 1) {
    let stripped = false;
    for (const name of sorted) {
      if (!current.startsWith(name, 1)) continue;
      const nextIndex = 1 + name.length;
      if (nextIndex < current.length && !/^\s/u.test(current[nextIndex]!)) continue;
      current = current.slice(nextIndex).trimStart();
      stripped = true;
      break;
    }
    if (!stripped) break;
  }
  return current;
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
    readOnly: trust.external || (!options.ownerSender && config.readOnlyTools !== false),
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
  bridge?: Pick<NonNullable<PersonalSubstituteTurnEvidence['bridge']>, 'external' | 'chatMode' | 'forwarded' | 'leadingMention' | 'selfMentionAfterPrefix' | 'ownerSelfChat' | 'p2pPeer' | 'nativeP2p' | 'nativeGroup' | 'unprefixedRequest' | 'selfPresence'>;
  sender: PersonalSubstituteSenderIdentity;
  /** Routing text after leading Lark mentions have been removed. */
  text: string;
  /** Whether the current event explicitly mentions a configured target. */
  targetMentioned: boolean;
  /** Verified display names of structured target mentions for post-prefix stripping. */
  targetMentionNames?: readonly string[];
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
  ownerBang?: true;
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

/** Single runtime rule table shared by initial admission and the post-async
 * revalidation. Manual pause and the blocklist precede every relaxation. */
export function evaluatePersonalSubstituteGate(
  input: PersonalSubstituteGateInput,
): PersonalSubstituteGateResult {
  const { mode, sender } = input;
  const config = mode.personalSubstitute;
  if (!config.enabled || mode.replyAsOwner !== true || mode.targets.length === 0) return denied('disabled');
  const chatIds = [...new Set([input.chatId, ...(input.chatIds ?? [])])];
  const bang = input.chatType === 'group' && !input.bridge && !input.targetMentioned
    ? matchOwnerBang(mode, input.chatId, sender, input.text) : undefined;
  const ownerPrefix = input.chatType === 'group' && input.bridge
    ? (input.bridge.nativeGroup === true
      ? matchNativeGroupOwnerQuestion(mode, input.chatId, chatIds, sender, input.text)
      : matchUnifiedOwnerGroupQuestion(mode, input.chatId, sender, input.text))
    : undefined;
  const selfChat = input.bridge?.ownerSelfChat;
  const humanDm = input.chatType === 'p2p' && config.enableDm !== false;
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
  const matchesChat = (configured: readonly string[] | undefined) =>
    configured?.some(chatId => chatIds.includes(chatId)) === true;
  const scope = personalSubstituteScopeRejection(config, input.chatType, input.chatId, chatIds);
  if (scope) return denied(scope);

  const senderOpenId = sender.openId;
  if (sender.senderType !== undefined && sender.senderType !== 'user') return denied('sender_ignored');
  if (senderOpenId && config.ignoredSenderOpenIds?.includes(senderOpenId)) return denied('sender_ignored');
  const ownerSender = isPersonalSubstituteOwnerSender(mode, sender);

  // An owner-authored DM may be addressed to a colleague or Bot. Require
  // independent peer evidence, even for a trusted sender or an active duty.
  // Authenticated native direct-P2P uses REST sender + peer evidence instead of
  // plugin peer metadata; scope, sender, prefix, pause and trust checks still run.
  const nativeDirectP2p = input.chatType === 'p2p'
    && input.bridge?.nativeP2p === true && input.bridge.chatMode === 'direct';
  const nativeOwnerDm = nativeDirectP2p && isPersonalSubstituteNativeOwnerSender(mode, sender);
  const nativeColleagueOwnerDm = nativeOwnerDm && !selfChat;
  // ignoreMentionsBetweenTargets suppresses group mutual mentions between
  // targets; it must never kill an owner's explicit-prefix ask (including
  // `ask @self ...`) inside an internal 1:1 colleague DM.
  if (ownerSender && config.ignoreMentionsBetweenTargets === true && !nativeColleagueOwnerDm) {
    return denied('sender_ignored');
  }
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
  const alwaysOnGroup = input.chatType === 'group' && matchesChat(config.alwaysOnChats);
  if (hours?.enabled && !alwaysOnGroup && !bang) {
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
    // A sender exemption, duty window or legacy reader without a synchronized
    // policy cannot grant this path. Recheck the live rule on queued turns.
    if (!input.bridge?.unprefixedRequest || prefixRequired || config.allowExternal) return denied('prefix_required');
    if (input.bridge.external !== false || input.bridge.forwarded || input.hasAttachments) return denied('chat_not_allowed');
    if (sender.senderType !== 'user' || !/^ou_[\w-]{1,125}$/.test(senderOpenId ?? '')
        || !boundOwner(mode.targets) || ownerSender !== !!selfChat) return denied('sender_ignored');
    if (input.chatType === 'p2p') {
      if ((!peer && !selfChat) || input.text.trimStart().startsWith('@')) return denied('chat_not_allowed');
      if (!selfChat && config.readOnlyTools === false) return denied('disabled');
      if (selfChat && (!hasFixedSelfChatSignature(config) || input.text.trimStart().startsWith('/')
          || [config.pauseCommand, config.resumeCommand].includes(input.text.trim().toLowerCase()))) {
        return denied('sender_ignored');
      }
    } else if (!input.targetMentioned || !input.bridge.leadingMention) return denied('mention_required');
  }
  // Native group polling never has a synchronized plugin route, so the
  // all-internal-group evidence block below does not run for it. A forwarded
  // or merged message must not be executed as an authored request on this leg
  // either; the poller maps upper_message_id to bridge.forwarded.
  if (input.chatType === 'group' && input.bridge?.nativeGroup && input.bridge.forwarded) {
    return denied('chat_not_allowed');
  }
  const nativeGroupOwner = input.chatType === 'group' && input.bridge?.nativeGroup === true
    && (ownerSender || isPersonalSubstituteNativeOwnerSender(mode, sender));
  if (nativeGroupOwner) {
    if (personalSubstituteOwnerIdentityConflict(mode.targets, sender)) {
      return denied('sender_ignored');
    }
    if (input.bridge!.external !== false && (config.allowExternal !== true || !input.targetMentioned)) {
      return denied('chat_not_allowed');
    }
    // Plain unprefixed owner speech in a native group is always observation-only
    // (records ownerSpokeAt) even when groupRequirePrefix/requireMention are off.
    if (effectivePrefixes.length === 0 || !configuredPrefix) {
      return denied(
        input.targetMentioned && prefixRequired && effectivePrefixes.length > 0
          ? 'prefix_required'
          : 'sender_ignored',
      );
    }
    if (input.hasAttachments) return denied('chat_not_allowed', true);
    if (!configuredPrefix.text) return denied('empty_prompt', true);
  }
  // Native P2P observes ordinary owner/colleague conversations. Only an
  // authenticated plugin question can be exempt from the explicit prefix.
  if (nativeColleagueOwnerDm) {
    if (personalSubstituteOwnerIdentityConflict(mode.targets, sender)) {
      return denied('sender_ignored');
    }
    // Even with dmRequirePrefix: false, owner speech to a colleague requires an
    // explicit configured prefix; empty prefix list or plain text stays
    // observation-only (records ownerSpokeAt).
    if (!configuredPrefix) return denied('prefix_required');
    if (input.bridge!.external !== false || input.bridge!.forwarded
        || input.bridge!.leadingMention || input.hasAttachments
        || chatIds.some(id => id !== input.chatId)) {
      return denied('chat_not_allowed', true);
    }
    // Require a fixed non-empty signature to guarantee anti-loop suppression.
    if (!hasFixedSelfChatSignature(config)) return denied('sender_ignored', true);
    if (!matchesPersonalPeer(peer, input.chatId, senderOpenId, boundOwner(mode.targets), false, {
      external: false,
      allowOwnerInColleagueChat: true,
    })) {
      return denied('sender_ignored', true);
    }
    if (!configuredPrefix.text) return denied('empty_prompt', true);
  } else if (nativeDirectP2p && selfChat) {
    if (!configuredPrefix?.text) return denied('prefix_required');
    if (input.bridge!.external !== false || input.bridge!.forwarded
        || input.bridge!.leadingMention || input.hasAttachments
        || sender.senderType !== 'user' || !sender.isSelf
        || !senderOpenId || senderOpenId !== boundOwner(mode.targets)
        || chatIds.some(id => id !== input.chatId)
        || selfChat.chatId !== input.chatId || selfChat.peerOpenId !== senderOpenId
        || (peer && !matchesPersonalPeer(peer, input.chatId, senderOpenId, boundOwner(mode.targets), true))) {
      return denied('sender_ignored');
    }
  } else if ((selfChat || humanDm || nativeOwnerDm) && !bare && !configuredPrefix?.text) {
    return denied('prefix_required');
  }
  if (input.chatType === 'group' && input.bridge && (usesAllInternalGroups(config) || bare)) {
    // Unlisted groups require positive internal evidence and an authored
    // question even during duty hours or for otherwise trusted senders.
    if (input.bridge.external !== false || input.bridge.forwarded || input.hasAttachments
        || (input.bridge.chatMode !== 'group' && input.bridge.chatMode !== 'topic')) return denied('chat_not_allowed');
    if (sender.senderType !== 'user' || !senderOpenId || !boundOwner(mode.targets)) return denied('sender_ignored');
    if (!ownerSender && config.readOnlyTools === false) return denied('disabled');
    if (!bare && !configuredPrefix?.text) return denied('prefix_required');
    if (!input.targetMentioned && (!ownerPrefix || input.bridge.leadingMention)) return denied('mention_required');
  }
  const prefix = configuredPrefix;
  const explicitPrefix = !!prefix;
  const dutyActive = isPersonalSubstituteDutyActive(config.dutyMode, input.now);
  const directOwnerQuestion = ownerPrefix && input.bridge?.external === false
    && (input.bridge.chatMode === 'group' || input.bridge.chatMode === 'topic')
    && !input.bridge.forwarded && !input.bridge.leadingMention;
  if (ownerSender && effectivePrefixes.length === 0 && !bare && !bang) {
    return denied('sender_ignored', false, dutyActive);
  }
  if (input.chatType === 'group' && config.requireMention !== false && !input.targetMentioned
      && !directOwnerQuestion && !bang) {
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
  // Only discount a matching native observation of this self question.
  // Earlier speech and any newer presence still pause both admission passes.
  const observation = (bare && selfChat) || input.bridge?.nativeGroup === true
    ? input.bridge?.selfPresence
    : undefined;
  const spokeAt = observation && observation.at === input.ownerSpokeAt ? observation.previous : input.ownerSpokeAt;
  const presencePaused = pauseMinutes > 0 && spokeAt !== undefined
    && input.now >= spokeAt && input.now - spokeAt < pauseMinutes * 60_000;
  const explicitPresenceBypass = config.explicitPrefixBypassesPresencePause !== false
    && explicitPrefix && (input.chatType === 'p2p' || input.targetMentioned || directOwnerQuestion || bang);
  if (presencePaused && !explicitPresenceBypass) {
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
  // Project out authenticated target/self mentions right after the prefix from
  // the model view; if nothing remains, reject as empty_prompt.
  const selfMention = selfChat && input.bridge?.selfMentionAfterPrefix;
  if (selfMention && configuredPrefix
      && promptText.startsWith(selfMention) && /^(?:\s|$)/u.test(promptText.slice(selfMention.length))) {
    promptText = promptText.slice(selfMention.length).trimStart();
  }
  if (configuredPrefix && input.targetMentionNames?.length
      && (input.chatType === 'group' || (nativeDirectP2p && !selfChat))) {
    promptText = stripLeadingVerifiedTargetMentions(promptText, input.targetMentionNames);
  }
  if (!promptText && !input.hasAttachments) return denied('empty_prompt', explicitPrefix, dutyActive);
  return {
    ok: true,
    reason: 'ok',
    ...(bang ? { ownerBang: true as const } : {}),
    promptText,
    ...(config.customPrompt ? { customPrompt: config.customPrompt } : {}),
    explicitPrefix,
    dutyActive,
  };
}
