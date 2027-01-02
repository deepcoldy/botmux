import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { getBot, type SubstituteTarget } from '../bot-registry.js';
import { logger } from '../utils/logger.js';
import {
  isPersonalSubstituteOwnerMessage,
  isPersonalSubstituteOwnerOutboundEcho,
} from '../services/personal-substitute-state-store.js';
import {
  isActivePersonalSubstitute,
  evaluatePersonalSubstituteGate,
  isPersonalSubstituteNativeOwnerColleagueDm,
  isPersonalSubstituteNativeOwnerSender,
  matchPersonalSubstitutePrefix,
  isPersonalSubstituteOwnerSender,
  personalSubstituteOwnerIdentityMatchesAnyTarget,
  personalSubstituteOwnerTargetMatch,
  personalSubstituteTargetMatchesSender,
  personalSubstituteTrustAdmission,
  type EffectivePersonalSubstituteMode,
  type EffectiveSubstituteMode,
  type PersonalSubstituteGateResult,
  type PersonalSubstituteSenderIdentity,
} from './personal-substitute-runtime.js';
import {
  effectivePersonalSubstituteSceneTriggerPrefixes,
  boundOwner,
  personalSubstituteNativeP2pActive,
  personalSubstituteNativeP2pOwner,
  personalSubstituteNativeP2pOwnerTransport,
  personalSubstituteNativeGroupActive,
  personalSubstituteTransport,
  personalSubstituteUniqueOwnerTarget,
  requiresPersonalSubstitutePrefix,
  type PersonalSubstituteGlobalConfig,
} from './personal-substitute-config.js';
import { planPersonalReplyForAdmission, type PersonalReplyPlan } from './personal-substitute-reply-plan.js';
import { isNativeTopicId } from './native-topic-id.js';
import {
  boundedDelivery,
  FailingDeliveries,
  PLUGIN_DELIVERY_GIVE_UP_MS,
  type PersonalSubstituteIntakeState,
  type PersonalSubstituteUnansweredQuestion,
} from './personal-substitute-intake-health.js';
import { personalSubstituteInboundRoute, pluginInboundPolicy, PluginInboundSource, usesAllInternalGroups, type PersonalSubstituteInboundSource } from './personal-substitute-inbound-source.js';
import {
  botReadOnlySessionRoutingAnchor,
} from './bot-read-only-admission.js';
import {
  personalSubstituteSessionLaneForTurn,
  personalSubstituteSessionRoutingAnchor,
} from './personal-substitute-session-lane.js';
import { resolveRoutingBotReadOnly } from './bot-read-only-routing.js';
import { isBroadcastMentionEntry, resolvePostBody } from '../im/lark/message-parser.js';
import {
  createImUserBridgeGateway,
  type ImUserBridgeGateway,
} from './plugins/im-user-bridge/gateway.js';
import {
  ImUserBridgePollError,
  PLUGIN_IM_USER_BRIDGE_INBOUND_MAX_TEXT_LENGTH,
  PLUGIN_IM_USER_BRIDGE_INBOUND_MAX_WAIT_SEC,
  truncateInboundTextForModel,
  type ImUserBridgeEffectivePolicy,
  type ImUserBridgeInboundIdentity,
  type ImUserBridgeInboundMention,
  type ImUserBridgeInboundMessage,
  type ImUserBridgeInboundPollResponse,
  type ImUserBridgeInboundSender,
} from './plugins/im-user-bridge/protocol.js';
import type { RoutingContext } from '../im/lark/event-dispatcher.js';
import { buildWorkflowGrillPrompt } from '../im/lark/workflow-slash-command.js';

const DEDUP_TTL_MS = 10 * 60_000;
const DEDUP_FALLBACK_BUCKET_MS = 60_000;
const DEDUP_MAX_ENTRIES = 8_192;
const PENDING_BATCH_DEFAULT_MAX_AGE_MS = 60_000;
const MIN_RECONCILE_INTERVAL_MS = 10;
const DEFAULT_RECONCILE_INTERVAL_MS = 1_000;
const MIN_POLL_WAIT_SEC = 1;
const DEFAULT_POLL_WAIT_SEC = 20;
const DEFAULT_STATUS_CACHE_TTL_MS = 45_000;
const MAX_STATUS_CACHE_TTL_MS = 60_000;
const RATE_LIMIT_BACKOFF_BASE_MS = 5_000;
const RATE_LIMIT_BACKOFF_MAX_MS = 60_000;
const RATE_LIMIT_MAX_FAILURES = 5;
const RATE_LIMIT_JITTER_FRACTION = 0.25;
const RATE_LIMIT_HEALTHY_POLLS_TO_DECAY = 3;
const RATE_LIMIT_HEALTHY_WINDOW_MS = 60_000;
const LEADING_WS_RE = /\s+/uy;
const MENTION_BOUNDARY_RE = /[\s/!！@]/u;
// Lark may omit the broadcast row while retaining its canonical/display token.
// A real user with the same name still wins when a non-broadcast mention matches.
const KNOWN_BROADCAST_OPENING_RE = /^@(?:_all|所有人|everyone)(?=[\s/!！@]|$)/iu;
const SCOPE_OR_DISABLED_REASONS: ReadonlySet<PersonalSubstituteGateResult['reason']> = new Set([
  'disabled',
  'scene_disabled',
  'chat_not_allowed',
  'signed_owner_message',
]);

function nonEmptyId(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function normalizeIdentity(identity: ImUserBridgeInboundIdentity): ImUserBridgeInboundIdentity {
  const openId = nonEmptyId(identity.openId);
  const userId = nonEmptyId(identity.userId);
  const unionId = nonEmptyId(identity.unionId);
  const name = nonEmptyId(identity.name);
  return {
    ...(openId ? { openId } : {}),
    ...(userId ? { userId } : {}),
    ...(unionId ? { unionId } : {}),
    ...(name ? { name } : {}),
  };
}

/** Return true when an authenticated self/mention identity supplies a stable
 * ID that conflicts with any configured alias. Missing/disjoint ID namespaces
 * remain non-contradicting; this stricter sanitizer also rejects an unrelated
 * identity claiming isSelf. */
function hasContradictingTargetIds(
  targets: readonly SubstituteTarget[],
  identity: ImUserBridgeInboundIdentity,
): boolean {
  const openId = nonEmptyId(identity.openId);
  const userId = nonEmptyId(identity.userId);
  const unionId = nonEmptyId(identity.unionId);
  if (!openId && !userId && !unionId) return false;

  let comparable = false;
  let mismatched = false;
  const compare = (value: string | undefined, targetValue: string | undefined): void => {
    if (!value || !targetValue) return;
    comparable = true;
    if (value !== targetValue) mismatched = true;
  };
  for (const target of targets) {
    if (target.appId) continue;
    compare(openId, nonEmptyId(target.openId));
    compare(userId, nonEmptyId(target.userId));
    compare(unionId, nonEmptyId(target.unionId));
  }
  return comparable && mismatched;
}

function sanitizeInboundSenderForMode(
  mode: EffectivePersonalSubstituteMode,
  sender: ImUserBridgeInboundSender,
): ImUserBridgeInboundSender {
  const normalized = normalizeIdentity(sender);
  const isUserSender = sender.senderType === undefined || sender.senderType === 'user';
  const contradicts = hasContradictingTargetIds(mode.targets, normalized);
  return {
    ...normalized,
    senderType: sender.senderType,
    isSelf: sender.isSelf === true && isUserSender && !contradicts,
  };
}

function isVerifiedOwnerSender(
  mode: EffectivePersonalSubstituteMode,
  sender: ImUserBridgeInboundSender,
  nativeP2p = false,
  nativeGroup = false,
): boolean {
  if (sender.senderType !== undefined && sender.senderType !== 'user') return false;
  const normalized = normalizeIdentity(sender);
  if (hasContradictingTargetIds(mode.targets, normalized)) return false;
  const sanitized: PersonalSubstituteSenderIdentity = {
    ...normalized,
    senderType: sender.senderType,
    isSelf: sender.isSelf === true,
  };
  const nativeTargetMatch = nativeP2p || nativeGroup
    ? personalSubstituteOwnerIdentityMatchesAnyTarget(mode.targets, sanitized)
    : false;
  return nativeP2p
    ? isPersonalSubstituteNativeOwnerSender(mode, sanitized) || nativeTargetMatch
    : isPersonalSubstituteOwnerSender(mode, sanitized) || nativeTargetMatch;
}

function isVerifiedTargetMention(
  mode: EffectivePersonalSubstituteMode,
  mention: ImUserBridgeInboundMention,
): boolean {
  const normalized = normalizeIdentity(mention);
  if (hasContradictingTargetIds(mode.targets, normalized)) return false;
  if (mention.isSelf === true) return true;
  return mode.targets.some(target => personalSubstituteTargetMatchesSender(target, normalized));
}

function serializePersonalSubstituteTargets(targets: readonly SubstituteTarget[] | undefined): string {
  if (!targets || targets.length === 0) return '';
  return targets
    .map(target => [
      nonEmptyId(target.appId) ?? '',
      nonEmptyId(target.openId) ?? '',
      nonEmptyId(target.userId) ?? '',
      nonEmptyId(target.unionId) ?? '',
    ].join('\x1f'))
    .sort()
    .join('\x1e');
}

function skipLeadingWhitespace(text: string, offset: number): number {
  LEADING_WS_RE.lastIndex = offset;
  const match = LEADING_WS_RE.exec(text);
  return match ? offset + match[0].length : offset;
}

type DedupSource = 'bot-ws' | 'user-bridge';
type DedupSettlement = 'delivered' | 'ignored';
type DedupEntry = {
  expiresAt: number; sources: number; eventId?: string; owner?: symbol; settlement?: DedupSettlement;
};
type DedupInput = {
  larkAppId: string;
  source: DedupSource;
  chatId: string;
  senderId: string;
  text: string;
  createdAtMs: number;
  eventId?: string;
  messageIds?: readonly (string | undefined)[];
};

export interface PersonalSubstituteMessageDedupClaim {
  claimed: boolean;
  /** A different transport is still deciding whether this event is admitted. */
  duplicatePending: boolean;
  /** Settle every normal route outcome, including a policy denial. */
  complete(settlement?: DedupSettlement): void;
  /** Idempotently release only entries still owned by this exact claim. */
  release(): void;
}

/** Synchronous check-and-mark ledger shared by Bot WS and personal-bridge ingress.
 * Message ids dedupe retries on either path. The fallback fingerprint is
 * source-aware so a person can intentionally send the same text twice on one
 * path, while the two transports still collapse their copy of one event. */
export class PersonalSubstituteMessageDedupLedger {
  private readonly entries = new Map<string, DedupEntry>();
  private readonly pendingOwners = new Set<symbol>();
  private readonly maxEntries: number;

  constructor(maxEntries = DEDUP_MAX_ENTRIES) {
    this.maxEntries = Number.isFinite(maxEntries) && maxEntries >= 1
      ? Math.floor(maxEntries)
      : DEDUP_MAX_ENTRIES;
  }

  claim(input: DedupInput, now = Date.now()): boolean {
    const claim = this.claimWithLease(input, now);
    claim.complete();
    return claim.claimed;
  }

  /** A failed pre-admission delivery may release its own claim without deleting
   * a newer claim that reused the same fallback bucket. Rejected cross-source
   * duplicates do not take ownership: their aliases remain part of the original
   * delivery's lease and are released together with it. */
  claimWithLease(input: DedupInput, now = Date.now()): PersonalSubstituteMessageDedupClaim {
    return this.lease(input, now, false);
  }

  /** An ordinary Bot route may supersede a cross-transport copy that was fully
   * evaluated but only denied by personal gates. A pending or actually delivered
   * copy still wins, so WS fallback cannot double-deliver or swallow a turn. */
  claimOrdinaryWithLease(input: DedupInput, now = Date.now()): PersonalSubstituteMessageDedupClaim {
    return this.lease(input, now, true);
  }

  private lease(input: DedupInput, now: number, overrideIgnored: boolean): PersonalSubstituteMessageDedupClaim {
    const owner = Symbol('personal-substitute-message-claim');
    const outcome = this.claimOwned(input, now, owner, overrideIgnored);
    let active = outcome.claimed;
    if (active) this.pendingOwners.add(owner);
    return {
      claimed: outcome.claimed,
      duplicatePending: outcome.duplicatePending,
      complete: (settlement: DedupSettlement = 'delivered') => {
        if (!active) return;
        active = false;
        this.pendingOwners.delete(owner);
        for (const entry of this.entries.values()) {
          if (entry.owner === owner) entry.settlement = settlement;
        }
      },
      release: () => {
        if (!active) return;
        active = false;
        this.pendingOwners.delete(owner);
        for (const [key, entry] of this.entries) {
          if (entry.owner === owner) this.entries.delete(key);
        }
      },
    };
  }

  private claimOwned(input: DedupInput, now: number, owner: symbol, overrideIgnored: boolean): {
    claimed: boolean;
    duplicatePending: boolean;
  } {
    const effectiveNow = Number.isFinite(now) ? now : Date.now();
    this.prune(effectiveNow);
    const eventId = nonEmptyId(input.eventId);
    const normalizedMessageIds = [...new Set(
      (input.messageIds ?? [])
        .map(id => nonEmptyId(id))
        .filter((id): id is string => !!id),
    )];
    const ids = [
      ...normalizedMessageIds.map(id => `id\0${input.larkAppId}\0${id}`),
      ...(eventId ? [`event\0${input.larkAppId}\0${eventId}`] : []),
    ];
    const effectiveCreatedAtMs = Number.isFinite(input.createdAtMs) ? input.createdAtMs : effectiveNow;
    const fingerprint = createHash('sha256')
      .update(input.chatId).update('\0').update(input.senderId).update('\0')
      .update(input.text.replace(/\s+/gu, ' ').trim().toLowerCase()).digest('hex');
    const fallback = `fallback\0${input.larkAppId}\0${Math.floor(effectiveCreatedAtMs / DEDUP_FALLBACK_BUCKET_MS)}\0${fingerprint}`;
    const sourceBit = input.source === 'bot-ws' ? 1 : 2;
    const isPending = (entry: DedupEntry) => entry.owner !== undefined && this.pendingOwners.has(entry.owner);
    const canOverride = (entry: DedupEntry) => overrideIgnored && entry.settlement === 'ignored' && !isPending(entry);
    for (const key of ids) {
      const existing = this.entries.get(key);
      if (existing && existing.expiresAt > effectiveNow && !canOverride(existing)) {
        const siblingExpiresAt = Math.max(existing.expiresAt, effectiveNow + DEDUP_TTL_MS);
        existing.expiresAt = siblingExpiresAt;
        for (const siblingKey of ids) {
          if (siblingKey === key) continue;
          const siblingExisting = this.entries.get(siblingKey);
          if (!siblingExisting || siblingExisting.expiresAt <= effectiveNow || canOverride(siblingExisting)) {
            this.set(siblingKey, {
              expiresAt: siblingExpiresAt,
              sources: 3,
              owner: existing.owner,
              ...(existing.settlement ? { settlement: existing.settlement } : {}),
            });
          }
        }
        return { claimed: false, duplicatePending: isPending(existing) };
      }
    }
    const previousFallback = this.entries.get(fallback);
    const distinctProviderEvent = !!(eventId && previousFallback?.eventId
      && eventId !== previousFallback.eventId);
    if (previousFallback && previousFallback.expiresAt > effectiveNow && !canOverride(previousFallback)
        && (previousFallback.sources & sourceBit) === 0 && !distinctProviderEvent) {
      previousFallback.sources |= sourceBit;
      previousFallback.expiresAt = effectiveNow + DEDUP_TTL_MS;
      previousFallback.eventId ??= eventId;
      for (const id of ids) this.set(id, {
        expiresAt: effectiveNow + DEDUP_TTL_MS, sources: 3, owner: previousFallback.owner,
        ...(previousFallback.settlement ? { settlement: previousFallback.settlement } : {}),
      });
      return { claimed: false, duplicatePending: isPending(previousFallback) };
    }
    const expiresAt = effectiveNow + DEDUP_TTL_MS;
    for (const id of ids) this.set(id, { expiresAt, sources: 3, owner });
    const inheritedEventId = eventId
      ?? (previousFallback && previousFallback.expiresAt > effectiveNow && canOverride(previousFallback)
        ? previousFallback.eventId
        : undefined);
    this.set(fallback, {
      expiresAt,
      sources: sourceBit,
      ...(inheritedEventId ? { eventId: inheritedEventId } : {}),
      owner,
    });
    return { claimed: true, duplicatePending: false };
  }

  private set(key: string, value: DedupEntry): void {
    this.entries.delete(key);
    this.entries.set(key, value);
    while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value!);
  }

  private prune(now: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(key);
    }
  }
}

const dedupLedgers = new Map<string, PersonalSubstituteMessageDedupLedger>();
export function personalSubstituteMessageDedup(larkAppId: string): PersonalSubstituteMessageDedupLedger {
  let ledger = dedupLedgers.get(larkAppId);
  if (!ledger) {
    ledger = new PersonalSubstituteMessageDedupLedger();
    dedupLedgers.set(larkAppId, ledger);
  }
  return ledger;
}

/** Test isolation only; production entries live for their bounded TTL. */
export function __testOnly_resetPersonalSubstituteMessageDedup(): void {
  dedupLedgers.clear();
}

export function stripLeadingMentionNames(
  rawText: string,
  mentions: readonly ImUserBridgeInboundIdentity[],
): string {
  let offset = skipLeadingWhitespace(rawText, 0);
  if (offset >= rawText.length || rawText.charCodeAt(offset) !== 64 /* '@' */) {
    return offset === 0 ? rawText : rawText.slice(offset);
  }
  const uniqueNames = new Set<string>();
  for (const mention of mentions) {
    const name = mention.name?.trim();
    if (name) uniqueNames.add(name);
  }
  const buckets = new Map<string, string[]>();
  for (const name of uniqueNames) {
    const first = name[0]!;
    let bucket = buckets.get(first);
    if (!bucket) {
      bucket = [];
      buckets.set(first, bucket);
    }
    bucket.push(name);
  }
  for (const bucket of buckets.values()) {
    bucket.sort((a, b) => b.length - a.length);
  }

  const maxStrips = Math.max(mentions.length * 2, 64);
  let strips = 0;
  while (strips < maxStrips && offset < rawText.length && rawText.charCodeAt(offset) === 64 /* '@' */) {
    const afterAt = offset + 1;
    if (afterAt >= rawText.length) break;
    const candidates = buckets.get(rawText[afterAt]!);
    let matched = false;
    if (candidates) {
      for (const name of candidates) {
        if (!rawText.startsWith(name, afterAt)) continue;
        const nextOffset = afterAt + name.length;
        // A longer display name beginning with the same bytes is a different mention.
        if (nextOffset < rawText.length && !MENTION_BOUNDARY_RE.test(rawText[nextOffset]!)) continue;
        offset = skipLeadingWhitespace(rawText, nextOffset);
        strips += 1;
        matched = true;
        break;
      }
    }
    if (!matched) {
      const knownBroadcast = rawText.slice(offset).match(KNOWN_BROADCAST_OPENING_RE);
      if (!knownBroadcast) break;
      offset = skipLeadingWhitespace(rawText, offset + knownBroadcast[0].length);
      strips += 1;
    }
  }
  return offset === 0 ? rawText : rawText.slice(offset);
}

export interface PersonalSubstituteInboundAdmissionDeps {
  dedup?: PersonalSubstituteMessageDedupLedger;
  isKnownOwnerEcho?(chatIds: readonly string[], messageIds: readonly string[]): boolean;
  /** Selected-Bot identity in the authenticated bridge's own mention projection. */
  isDirectBotMention?(message: ImUserBridgeInboundMessage): boolean;
  now?: () => number;
}

export type PersonalSubstituteInboundAdmission =
  | { ok: false; reason: 'invalid_identity' | 'outbound_echo' | 'duplicate' | 'duplicate_pending' | 'external_blocked' | 'unverified_thread' | 'ordinary_bot_mention'; gate?: PersonalSubstituteGateResult }
  | { ok: false; reason: PersonalSubstituteGateResult['reason']; gate: PersonalSubstituteGateResult }
  | {
      ok: true;
      gate: PersonalSubstituteGateResult;
      promptText: string;
      customPrompt?: string;
      targetMentioned: boolean;
      addressesSomebodyElse: boolean;
      readOnly: boolean;
      chatId: string;
      replyTarget: PersonalReplyPlan['target'];
      replyPlan: PersonalReplyPlan;
      senderName?: string;
      /** Roll back only a delivery that failed before durable admission. */
      releaseClaim(): void;
      /** Settle every normal or post-admission outcome. */
      completeClaim(settlement?: 'delivered' | 'ignored'): void;
    };

function defaultEcho(chatIds: readonly string[], messageIds: readonly string[], larkAppId: string): boolean {
  return messageIds.some(messageId => chatIds.some(chatId => isPersonalSubstituteOwnerMessage(larkAppId, chatId, messageId)));
}

function mentionsBridgeTarget(mode: EffectivePersonalSubstituteMode, message: ImUserBridgeInboundMessage,
  directBotMention = false, unprefixed = false): boolean {
  if (message.chatType === 'group' && (unprefixed || (!directBotMention && usesAllInternalGroups(mode.personalSubstitute)))) {
    // Multiple alias records for one Open ID merge into a single owner target.
    const owner = personalSubstituteUniqueOwnerTarget(mode.targets);
    const text = message.text.trimStart();
    return !!owner && message.mentions.some(mention => {
      const name = mention.name?.trim();
      const matchedTarget = personalSubstituteOwnerTargetMatch(mode.targets, mention);
      return isVerifiedTargetMention(mode, mention)
        && !!matchedTarget
        && nonEmptyId(matchedTarget.openId) === owner.openId
        && !!name
        && text.startsWith('@' + name)
        && /^\s/u.test(text.slice(name.length + 1));
    });
  }
  return message.mentions.some(mention => isVerifiedTargetMention(mode, mention));
}

type OpeningMentionIdentity = {
  name?: string;
  key?: string;
  openId?: string;
  userId?: string;
  unionId?: string;
  appId?: string;
};

/** Rich posts carry the authoritative opening order even when display names are
 * absent or equal. Return undefined when there is no opening at-node, so the
 * plain-text projection can still handle legacy bridge messages. */
function postAddressesSomebodyElse<T extends OpeningMentionIdentity>(
  message: { mentions: readonly T[]; postContent?: string },
  ours: (mention: T) => boolean,
): boolean | undefined {
  if (!message.postContent) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(message.postContent); } catch { return undefined; }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const body = resolvePostBody(parsed);
  let broadcast = false;
  for (const paragraph of body.content) {
    for (const node of Array.isArray(paragraph) ? paragraph : [paragraph]) {
      if (node?.tag === 'text' && typeof node.text === 'string' && node.text.trim()) {
        return broadcast ? !message.mentions.some(ours) : undefined;
      }
      if (node?.tag !== 'at') continue;
      const target = typeof node.user_id === 'string' ? node.user_id.trim() : '';
      if (!target) return true;
      const candidates = message.mentions.filter(mention =>
        mention.key === target || mention.openId === target || mention.userId === target
        || mention.unionId === target || mention.appId === target);
      if (target === 'all' || target === '@_all'
          || (candidates.length > 0 && candidates.every(isBroadcastMentionEntry))) {
        broadcast = true;
        continue;
      }
      // A mixed broadcast/person match is not safe evidence either. An unknown
      // first target, or any candidate that is not ours, fails closed.
      if (candidates.some(isBroadcastMentionEntry)) return true;
      return candidates.length === 0 || candidates.some(mention => !ours(mention));
    }
  }
  return broadcast ? !message.mentions.some(ours) : undefined;
}

/** Whether the message opens by mentioning somebody who is not one of `ours`.
 * `@everyone` in front is nobody in particular: look at who comes after it.
 * Plain text uses keys/names only to find the first mention; equal-name matches
 * with different identities are ambiguous and rejected rather than letting a
 * later owner mention excuse an opening address to somebody else. */
export function addressesSomebodyElse<T extends OpeningMentionIdentity>(
  message: { text: string; mentions: readonly T[]; postContent?: string },
  ours: (mention: T) => boolean,
): boolean {
  const text = message.text.trimStart();
  const post = postAddressesSomebodyElse(message, ours);
  if (post !== undefined) return post;
  // A parsed post with no opening at-node may still mention people later in the
  // body; those mentions do not make its opening address unknown.
  if (message.postContent) return text.startsWith('@');

  let rest = text;
  let broadcast = false;
  while (rest.startsWith('@')) {
    const matches: Array<{ mention: T; length: number }> = [];
    for (const mention of message.mentions) {
      const key = mention.key?.trim();
      const name = mention.name?.trim();
      const tokens = [...(key?.startsWith('@') ? [key] : []), ...(name ? ['@' + name] : [])];
      let length = 0;
      for (const token of tokens) {
        if (!rest.startsWith(token)) continue;
        const next = rest[token.length];
        if (next && !MENTION_BOUNDARY_RE.test(next)) continue;
        length = Math.max(length, token.length);
      }
      if (length > 0) matches.push({ mention, length });
    }
    if (matches.length === 0) {
      const knownBroadcast = rest.match(KNOWN_BROADCAST_OPENING_RE);
      if (!knownBroadcast) return true;
      broadcast = true;
      rest = rest.slice(knownBroadcast[0].length).trimStart();
      continue;
    }
    const longest = Math.max(...matches.map(match => match.length));
    const first = matches.filter(match => match.length === longest).map(match => match.mention);
    if (first.every(isBroadcastMentionEntry)) {
      broadcast = true;
      rest = rest.slice(longest).trimStart();
      continue;
    }
    if (first.some(isBroadcastMentionEntry)) return true;
    if (first.some(mention => !ours(mention))) return true;
    // Legacy plugins may provide no raw post. If a visible opening owner coexists
    // with another mention whose token cannot be located at all, its position is
    // unknown and must not be excused by the owner match.
    const allTokens = message.mentions.flatMap(mention => {
      const key = mention.key?.trim();
      const name = mention.name?.trim();
      return [...(key?.startsWith('@') ? [key] : []), ...(name ? ['@' + name] : [])];
    });
    const matchesTokenAt = (index: number, token: string): boolean => {
      if (!text.startsWith(token, index)) return false;
      const next = text[index + token.length];
      return !next || MENTION_BOUNDARY_RE.test(next);
    };
    const containsToken = (token: string): boolean => {
      for (let index = text.indexOf(token); index >= 0; index = text.indexOf(token, index + 1)) {
        if (!matchesTokenAt(index, token)) continue;
        // `@Ann` inside the longer configured name `@Ann Lee` is not an
        // independently located mention, even though the space looks like a boundary.
        const onlyLongerName = allTokens.some(candidate => candidate.length > token.length
          && matchesTokenAt(index, candidate));
        if (!onlyLongerName) return true;
      }
      return false;
    };
    return message.mentions.some(mention => {
      if (isBroadcastMentionEntry(mention) || ours(mention)) return false;
      const key = mention.key?.trim();
      const name = mention.name?.trim();
      const located = (key?.startsWith('@') && containsToken(key))
        || (name ? containsToken('@' + name) : false);
      return !located;
    });
  }
  if (broadcast) return !message.mentions.some(ours);
  // Some bridges remove the rendered mention but retain its identity. With no
  // visible @ at all, retain the legacy identity-only fallback; mixed or
  // unresolved opening post nodes never reach this fallback above.
  return message.mentions.length > 0 && !text.includes('@') && !message.mentions.some(ours);
}

function bridgeGateEvidence(message: ImUserBridgeInboundMessage, stripped: string) {
  const selfName = message.ownerSelfChat && message.mentions.find(m =>
    m.afterPrefix && m.key && m.isSelf && m.openId === message.sender.openId)?.name;
  return {
    ...(selfName ? { selfMentionAfterPrefix: '@' + selfName } : {}),
    external: message.isExternal, chatMode: message.chatMode,
    ...(message.ownerSelfChat ? { ownerSelfChat: { ...message.ownerSelfChat } } : {}),
    ...(message.p2pPeer ? { p2pPeer: { ...message.p2pPeer } } : {}),
    ...(message.forwarded ? { forwarded: true } : {}),
    ...(message.text.trimStart() !== stripped ? { leadingMention: true } : {}),
  };
}

/** Pure routing policy plus injected durable-state adapters. No Bot OpenAPI is
 * consulted: the personal bridge envelope is the sole authority for this turn. */
export function admitPersonalSubstituteInboundMessage(input: {
  larkAppId: string;
  message: ImUserBridgeInboundMessage;
  mode: EffectivePersonalSubstituteMode;
  /** Internal direct user-token P2P; never accepted from generic bridge wire. */
  nativeP2p?: true;
  /** Host-only evidence from the authenticated poll, never a message field. */
  unprefixedRequest?: true;
  /** Internal direct user-token group; never accepted from generic bridge wire. */
  nativeGroup?: true;
  deps?: PersonalSubstituteInboundAdmissionDeps;
}): PersonalSubstituteInboundAdmission {
  const { message, mode, larkAppId } = input;
  const deps = input.deps ?? {};
  const now = deps.now?.() ?? Date.now();
  const openChatId = nonEmptyId(message.openChatId);
  const providerChatId = nonEmptyId(message.providerChatId);
  const preferredChatId = nonEmptyId(message.chatId);
  const resolvedChatId = openChatId ?? providerChatId ?? preferredChatId;
  const openMessageId = nonEmptyId(message.openMessageId);
  const providerMessageId = nonEmptyId(message.providerMessageId);
  const resolvedMessageId = openMessageId ?? providerMessageId;
  if (!resolvedChatId || !resolvedMessageId) {
    return { ok: false, reason: 'invalid_identity' };
  }
  // Native topic reads require a provider-native omt_ container. Root/parent
  // evidence alone can route a reply, but it must never widen later tools to chat.
  if (input.nativeGroup === true && message.chatMode === 'topic' && !isNativeTopicId(message.threadId)) {
    return { ok: false, reason: 'unverified_thread' };
  }

  const chatIds = [...new Set([openChatId, providerChatId, preferredChatId]
    .filter((chatId): chatId is string => !!chatId))];
  const messageIds = [...new Set([openMessageId, providerMessageId]
    .filter((messageId): messageId is string => !!messageId))];
  // A provider receipt is authoritative even if the text lost its signature.
  // Reject before taking a lease or recording any route evidence.
  const knownOwnerEcho = deps.isKnownOwnerEcho
    ? deps.isKnownOwnerEcho(chatIds, messageIds)
    : defaultEcho(chatIds, messageIds, larkAppId);
  const fingerprint = () => {
    const matchedOwner = personalSubstituteOwnerTargetMatch(mode.targets, message.sender);
    const projectedSenderId = {
      ...(message.sender.openId ? { open_id: message.sender.openId } : {}),
      ...(message.sender.unionId ? { union_id: message.sender.unionId } : {}),
      ...(!message.sender.openId && matchedOwner?.openId ? { open_id: matchedOwner.openId } : {}),
      ...(!message.sender.unionId && matchedOwner?.unionId ? { union_id: matchedOwner.unionId } : {}),
    };
    return chatIds.some(chat_id => isPersonalSubstituteOwnerOutboundEcho(larkAppId, {
      chat_id, create_time: String(message.createdAtMs), mentions: message.mentions,
      message_type: message.postContent ? 'post' : 'text', content: message.postContent ?? JSON.stringify({ text: message.text }),
    }, { sender_type: message.sender.senderType, sender_id: projectedSenderId }));
  };
  if (knownOwnerEcho || fingerprint()) return { ok: false, reason: 'outbound_echo' };
  const sanitizedSender = sanitizeInboundSenderForMode(mode, message.sender);
  const senderId = sanitizedSender.openId ?? sanitizedSender.userId ?? sanitizedSender.unionId
    ?? (sanitizedSender.isSelf ? 'self' : sanitizedSender.name ?? 'unknown');
  const stripped = stripLeadingMentionNames(message.text, message.mentions);
  const dedup = deps.dedup ?? personalSubstituteMessageDedup(larkAppId);
  const claim = dedup.claimWithLease({
    larkAppId,
    source: 'user-bridge',
    chatId: resolvedChatId,
    senderId,
    text: stripped,
    createdAtMs: message.createdAtMs,
    eventId: nonEmptyId(message.eventId),
    messageIds,
  }, now);
  if (!claim.claimed) {
    return { ok: false, reason: claim.duplicatePending ? 'duplicate_pending' : 'duplicate' };
  }
  let handedOff = false;

  try {
    const ownerSender = isVerifiedOwnerSender(mode, message.sender, input.nativeP2p === true, input.nativeGroup === true);
    const directBotMention = message.chatType === 'group' && deps.isDirectBotMention?.(message) === true;
    // A simultaneous verified target remains an explicit hand-off even when the
    // Bot is named first. Without a direct Bot mention, retain the stricter
    // leading-owner rule for unified internal groups. The owner's own question is
    // judged by whom it opens with instead (addressesSomebodyElse below).
    const targetMentioned = mentionsBridgeTarget(
      mode, message, directBotMention || ownerSender, input.unprefixedRequest,
    );
    const addressedElsewhere = message.chatType === 'group' && addressesSomebodyElse(message, mention =>
      isVerifiedTargetMention(mode, mention) || deps.isDirectBotMention?.({ ...message, mentions: [mention] }) === true);
    const gate = evaluatePersonalSubstituteGate({
      mode,
      chatType: message.chatType,
      chatId: resolvedChatId,
      chatIds,
      sender: sanitizedSender,
      text: stripped,
      targetMentioned,
      addressesSomebodyElse: addressedElsewhere,
      now,
      bridge: {
        ...bridgeGateEvidence(message, stripped),
        ...(input.unprefixedRequest ? { unprefixedRequest: true as const } : {}),
        ...(input.nativeP2p === true ? { nativeP2p: true as const } : {}),
        ...(input.nativeGroup === true ? { nativeGroup: true as const } : {}),
      },
      hasAttachments: message.hasAttachments,
    });
    // Generic self-chat rejection is final; native direct P2P continues through
    // the ordinary route cleanup below so a Bot DM candidate can still yield.
    if (!gate.ok && input.nativeP2p !== true && message.chatType === 'p2p' && (message.ownerSelfChat
        || (ownerSender && mode.personalSubstitute.transport === 'platform'))) {
      return { ok: false, reason: gate.reason, gate };
    }
    const withinActiveScope = !SCOPE_OR_DISABLED_REASONS.has(gate.reason);
    if (gate.reason === 'signed_owner_message') return { ok: false, reason: gate.reason, gate };
    if (!withinActiveScope) {
      // Bot WS can answer a question with an attachment; the bridge cannot, and
      // must not take it away. Only the bridge can tell a forwarded message.
      if (message.chatType === 'group' && message.hasAttachments && !message.forwarded
          && gate.reason === 'chat_not_allowed') claim.release();
      else claim.complete('ignored');
      return { ok: false, reason: gate.reason, gate };
    }
    // Leave direct @Bot traffic to WS. A simultaneous @target remains an
    // explicit hand-off. Release the lease so ordinary routing can claim it.
    if (message.chatType === 'group'
        && (mode.personalSubstitute.transport === 'platform'
          || mode.personalSubstitute.requireMention !== false
          || effectivePersonalSubstituteSceneTriggerPrefixes(mode.personalSubstitute, 'group').length === 0)
        && !targetMentioned
        && directBotMention) {
      claim.release();
      return { ok: false, reason: 'ordinary_bot_mention', gate };
    }
    if (!gate.ok) {
      // Native P2P can observe the same bare DM before the plugin, whose
      // authenticated bare-DM exception may still admit it. A native-group
      // prefix rejection releases the in-memory lease too: only Bot WS has
      // membership proof and may legitimately admit the same authored message
      // under its relaxed group policy. The native poller persists its own
      // settlement immediately, while generic bridge groups hit the same gate
      // and cannot turn this release into execution.
      // A missing mention is one reader's view of the message. Another copy may
      // carry the sender ID that proves the owner, or need no mention at all, so
      // that rejection must not consume the question for whichever arrives second.
      if ((input.nativeGroup && gate.reason === 'prefix_required')
          || (message.chatType === 'group' && gate.reason === 'mention_required')
          || (input.nativeP2p && gate.reason === 'prefix_required'
          && mode.personalSubstitute.transport === 'platform' && !mode.personalSubstitute.allowExternal
          && personalSubstituteInboundRoute(mode.personalSubstitute, message.chatType) === 'plugin'
          && !requiresPersonalSubstitutePrefix(mode.personalSubstitute, message.chatType))) {
        claim.release();
      } else {
        claim.complete('ignored');
      }
      return { ok: false, reason: gate.reason, gate };
    }
    const trust = personalSubstituteTrustAdmission(
      mode.personalSubstitute,
      { external: message.isExternal },
      {
        ownerSender,
        scene: message.chatType,
        colleagueAudience: input.nativeP2p === true && isPersonalSubstituteNativeOwnerColleagueDm(mode, {
          chatType: message.chatType,
          chatId: resolvedChatId,
          sender: sanitizedSender,
          bridge: {
            ...bridgeGateEvidence(message, stripped),
            nativeP2p: true,
          },
        }),
      },
    );
    if (!trust.allow) {
      claim.complete('ignored');
      return { ok: false, reason: 'external_blocked', gate };
    }

    const replyPlan = planPersonalReplyForAdmission(mode.personalSubstitute, {
      ...message, chatId: resolvedChatId, messageId: resolvedMessageId, ownerSelfChat: !!message.ownerSelfChat,
      rootMessageId: nonEmptyId(message.rootMessageId), parentMessageId: nonEmptyId(message.parentMessageId),
    }, {
      ...(input.nativeP2p === true ? { nativeP2p: true as const } : {}),
      ...(input.nativeGroup === true ? { nativeGroup: true as const } : {}),
    });
    if (!replyPlan) {
      logger.warn('[personal-substitute] unverified_thread: missing or conflicting root, delivery suppressed');
      return { ok: false, reason: 'unverified_thread' };
    }
    handedOff = true;
    return {
      ok: true,
      gate,
      promptText: gate.promptText!,
      ...(gate.customPrompt ? { customPrompt: gate.customPrompt } : {}),
      targetMentioned,
      addressesSomebodyElse: addressedElsewhere,
      readOnly: trust.readOnly,
      chatId: resolvedChatId,
      replyPlan, replyTarget: replyPlan.target,
      ...(sanitizedSender.name ? { senderName: sanitizedSender.name } : {}),
      releaseClaim: claim.release,
      completeClaim: claim.complete,
    };
  } catch (error) {
    // The poller will request this cursor again. Do not let a partially evaluated
    // admission poison that retry before the caller receives the lease.
    claim.release();
    throw error;
  } finally {
    if (!handedOff) claim.complete();
  }
}

export function personalSubstituteInboundLarkEvent(message: ImUserBridgeInboundMessage): any {
  const openId = nonEmptyId(message.sender.openId);
  const userId = nonEmptyId(message.sender.userId);
  const unionId = nonEmptyId(message.sender.unionId);
  const senderName = nonEmptyId(message.sender.name);
  const eventId = nonEmptyId(message.eventId);
  const messageId = nonEmptyId(message.openMessageId) ?? nonEmptyId(message.providerMessageId) ?? '';
  const chatId = nonEmptyId(message.openChatId) ?? nonEmptyId(message.providerChatId) ?? nonEmptyId(message.chatId) ?? '';
  const rootId = nonEmptyId(message.rootMessageId);
  const parentId = nonEmptyId(message.parentMessageId);
  const threadId = nonEmptyId(message.threadId);
  const createdAtMs = Number.isFinite(message.createdAtMs) && message.createdAtMs >= 0
    ? Math.trunc(message.createdAtMs)
    : 0;
  return {
    schema: '2.0',
    header: { ...(eventId ? { event_id: eventId } : {}), event_type: 'im.message.receive_v1' },
    sender: {
      sender_id: {
        ...(openId ? { open_id: openId } : {}),
        ...(userId ? { user_id: userId } : {}),
        ...(unionId ? { union_id: unionId } : {}),
      },
      sender_type: message.sender.senderType,
      ...(senderName ? { sender_name: senderName } : {}),
    },
    message: {
      message_id: messageId,
      chat_id: chatId,
      chat_type: message.chatType,
      message_type: 'text',
      ...(message.forwarded ? { forwarded: true } : {}),
      content: JSON.stringify({ text: message.text }),
      create_time: String(createdAtMs),
      ...(rootId ? { root_id: rootId } : {}),
      ...(parentId ? { parent_id: parentId } : {}),
      ...(threadId ? { thread_id: threadId } : {}),
      mentions: message.mentions.map(mention => {
        const key = nonEmptyId(mention.key);
        const name = nonEmptyId(mention.name);
        const mOpenId = nonEmptyId(mention.openId);
        const mUserId = nonEmptyId(mention.userId);
        const mUnionId = nonEmptyId(mention.unionId);
        return {
          ...(key ? { key } : {}),
          ...(name ? { name } : {}),
          id: {
            ...(mOpenId ? { open_id: mOpenId } : {}),
            ...(mUserId ? { user_id: mUserId } : {}),
            ...(mUnionId ? { union_id: mUnionId } : {}),
          },
        };
      }),
    },
    __personalSubstituteInbound: true,
    ...(message.nativeQuotedMessageId ? {
      __personalSubstituteQuotedMessageId: message.nativeQuotedMessageId,
    } : {}),
    ...(message.quotedMessage ? {
      __personalSubstituteQuotedMessage: { ...message.quotedMessage },
    } : {}),
  };
}

export interface PersonalSubstituteInboundDeliveryOptions {
  larkAppId: string;
  resolveMode(): EffectiveSubstituteMode | undefined;
  ownsSession(anchor: string): boolean;
  handleThreadReply(data: any, ctx: RoutingContext): Promise<void>;
  handleNewTopic(data: any, ctx: RoutingContext): Promise<void>;
  admissionDeps?: PersonalSubstituteInboundAdmissionDeps;
}

/** Apply the bridge protocol cap only after full-text routing/classification.
 * Other Bot/CLI ingress keeps its existing payload semantics. */
export function capPersonalBridgeExecutionText(
  ctx: Pick<RoutingContext, 'personalBridgeInbound'>,
  text: string,
): string {
  return ctx.personalBridgeInbound === true
    ? truncateInboundTextForModel(text, PLUGIN_IM_USER_BRIDGE_INBOUND_MAX_TEXT_LENGTH)
    : text;
}

/** Shared by both daemon workflow entries after the full goal was classified. */
export function buildPersonalBridgeWorkflowPrompt(
  ctx: Pick<RoutingContext, 'personalBridgeInbound'>,
  goal: string,
): string {
  return capPersonalBridgeExecutionText(ctx, buildWorkflowGrillPrompt(goal));
}

export interface PersonalSubstituteInboundDeliveryContext {
  pluginId?: string;
  self?: ImUserBridgeInboundIdentity;
  effectivePolicy?: ImUserBridgeEffectivePolicy;
  hasSelfChat?: boolean;
  /** Internal-only native user-token P2P evidence; never parsed from plugin wire. */
  nativeP2p?: true;
  /** Internal-only native user-token group evidence; never parsed from plugin wire. */
  nativeGroup?: true;
  /** Exact pre-POST outbound body matched by the native poller. */
  ownerOutboundEcho?: boolean;
  /** Native-P2P internal-only unsupported media marker. The admission gate still
   * performs echo and sender-policy checks; no model turn is constructed. */
  unsupported?: true;
}

/** Route one authenticated bridge message through the ordinary daemon ingress.
 * The claim is rolled back only when the route throws before its shared ingress
 * box records durable admission; post-admission UX failures must not requeue it. */
/** The reader is signed in as somebody else, so none of its messages apply. */
class PersonalInboundOwnerMismatch extends Error {
  constructor() { super('personal_inbound_owner_mismatch'); }
}

export function createPersonalSubstituteInboundDelivery(
  options: PersonalSubstituteInboundDeliveryOptions,
): (message: ImUserBridgeInboundMessage, context?: PersonalSubstituteInboundDeliveryContext) => Promise<void> {
  const isDirectBotMention = options.admissionDeps?.isDirectBotMention ?? ((message: ImUserBridgeInboundMessage) => {
    try {
      const botOpenId = nonEmptyId(getBot(options.larkAppId).botOpenId);
      return !!botOpenId && message.mentions.some(mention => nonEmptyId(mention.openId) === botOpenId);
    } catch {
      return false;
    }
  });
  return async (message, context) => {
    const mode = options.resolveMode();
    const nativeP2p = context?.nativeP2p === true;
    const nativeGroup = context?.nativeGroup === true;
    const nativeDirect = nativeP2p || nativeGroup;
    const peerAttestedExternalDm = !nativeP2p && message.chatType === 'p2p' && !message.ownerSelfChat
      && message.isExternal === true && message.p2pPeer?.isExternal === true;
    if (!mode?.personalSubstitute || (nativeP2p && nativeGroup)) return;
    if (nativeP2p) {
      if (message.chatType !== 'p2p' || message.chatMode !== 'direct'
          || !personalSubstituteNativeP2pActive(mode.personalSubstitute)
          || !personalSubstituteNativeP2pOwner({ targets: mode.targets })) return;
    } else if (nativeGroup) {
      if (message.chatType !== 'group' || (message.chatMode !== 'group' && message.chatMode !== 'topic')
          || !personalSubstituteNativeGroupActive(mode.personalSubstitute)
          || !personalSubstituteNativeP2pOwner({ targets: mode.targets })
          || message.sender.senderType !== 'user') return;
    } else if (personalSubstituteInboundRoute(mode.personalSubstitute, message.chatType) !== 'plugin') return;
    const gateText = stripLeadingMentionNames(message.text, message.mentions);
    const prefix = matchPersonalSubstitutePrefix(gateText,
      effectivePersonalSubstituteSceneTriggerPrefixes(mode.personalSubstitute, message.chatType));
    const policy = context?.effectivePolicy;
    const unprefixedRequest = !nativeDirect && !prefix && mode.personalSubstitute.transport === 'platform'
      && !!context?.pluginId?.trim() && !!context.self?.openId && context.self.openId === boundOwner(mode.targets)
      && !!policy && !requiresPersonalSubstitutePrefix(mode.personalSubstitute, message.chatType)
      && isDeepStrictEqual(policy, pluginInboundPolicy(mode.personalSubstitute))
      && (message.ownerSelfChat ? context.hasSelfChat === true : !message.sender.isSelf);
    // Native P2P owns prefixed internal DMs. It never runs bare text, so
    // only a synchronized plugin can present that question for peer checks.
    if (!nativeP2p && message.chatType === 'p2p' && message.isExternal !== true
        && personalSubstituteNativeP2pActive(mode.personalSubstitute) && !unprefixedRequest) return;
    const canonicalOwner = personalSubstituteUniqueOwnerTarget(mode.targets);
    const hasAppTarget = mode.targets.some(item => item.appId?.trim());
    const target = nativeDirect
      ? personalSubstituteNativeP2pOwner({ targets: mode.targets })
      : canonicalOwner
        ?? (hasAppTarget
          ? undefined
          : mode.targets.find(
            item => !item.appId && (nonEmptyId(item.openId) || nonEmptyId(item.userId) || nonEmptyId(item.unionId)),
          ));
    if (!target) return;
    if (message.ownerSelfChat && context?.self?.openId !== message.ownerSelfChat.peerOpenId) return;
    if (mode.personalSubstitute.transport === 'platform' && context?.self?.openId
        && target?.openId && context.self.openId !== target.openId) {
      throw new PersonalInboundOwnerMismatch();
    }
    if (context?.self && hasContradictingTargetIds(mode.targets, normalizeIdentity(context.self))) {
      return;
    }
    if (message.p2pPeer && (!context?.self?.openId || context.self.openId !== boundOwner(mode.targets))) return;
    const admission = admitPersonalSubstituteInboundMessage({
      larkAppId: options.larkAppId,
      message,
      mode,
      ...(nativeP2p ? { nativeP2p: true as const } : {}),
      ...(unprefixedRequest ? { unprefixedRequest: true as const } : {}),
      ...(nativeGroup ? { nativeGroup: true as const } : {}),
      deps: {
        ...options.admissionDeps,
        isKnownOwnerEcho: (chatIds, messageIds) => context?.ownerOutboundEcho === true
          || (options.admissionDeps?.isKnownOwnerEcho?.(chatIds, messageIds) ?? defaultEcho(chatIds, messageIds, options.larkAppId)),
        isDirectBotMention,
      },
    });
    if (!admission.ok) {
      if (admission.reason === 'duplicate_pending') {
        throw new Error('personal substitute message is still being admitted by Bot WS');
      }
      return;
    }

    const sanitizedSender = sanitizeInboundSenderForMode(mode, message.sender);
    const nativeGroupCandidate = nativeGroup;
    const verifiedNativeGroupOwner = nativeGroupCandidate
      && isVerifiedOwnerSender(mode, sanitizedSender, false, nativeGroup === true);
    if (nativeGroupCandidate
      && (message.sender.isSelf === true || verifiedNativeGroupOwner)
      && (!admission.gate.explicitPrefix || !verifiedNativeGroupOwner)) {
      // Plain owner speech is observation-only in a native group. An explicit
      // configured prefix (and the target mention gate) is allowed through to
      // execution only for a complete, non-contradictory owner identity.
      // Echo/signature checks above already rejected AI answers and known
      // outbound echoes, so this cannot re-enter the loop.
      admission.completeClaim('ignored');
      return;
    }

    if (nativeDirect && context?.unsupported === true) {
      // The gate above has already applied echo suppression and sender policy.
      // Only execution is unsupported for native media.
      admission.completeClaim('ignored');
      return;
    }

    let ctx: RoutingContext | undefined;
    try {
      if (!target) {
        admission.completeClaim('ignored');
        return;
      }
      const openMessageId = nonEmptyId(message.openMessageId);
      const providerMessageId = nonEmptyId(message.providerMessageId);
      const messageId = openMessageId ?? providerMessageId!;
      const rootMessageId = nonEmptyId(message.rootMessageId);
      const parentMessageId = nonEmptyId(message.parentMessageId);
      const chatId = admission.chatId;
      const openChatId = nonEmptyId(message.openChatId);
      const providerChatId = nonEmptyId(message.providerChatId) ?? chatId;
      const preferredChatId = nonEmptyId(message.chatId) ?? chatId;
      // Keep literal prefix evidence separate from authorized bare requests.
      // Neither sender exemptions nor a format preference confer eligibility.
      const internalPrefixedRequest = (mode.personalSubstitute.transport === 'platform' || message.chatType === 'group')
        && admission.gate.explicitPrefix && !!prefix?.text
        && message.isExternal === false
        && !message.forwarded && !message.hasAttachments
        && message.sender.senderType === 'user'
        && (nativeP2p || message.chatType === 'group' || !!message.ownerSelfChat || !!message.p2pPeer);
      const externalGroupPrefixedRequest = message.chatType === 'group'
        && message.isExternal === true
        && mode.personalSubstitute.allowExternal === true
        && admission.gate.explicitPrefix && !!prefix?.text
        && !message.forwarded && !message.hasAttachments
        && message.sender.senderType === 'user';
      const prefixedRequest = internalPrefixedRequest
        || (peerAttestedExternalDm && mode.personalSubstitute.allowExternal === true
          && admission.gate.explicitPrefix && !!prefix?.text
          && !message.forwarded && !message.hasAttachments
          && message.sender.senderType === 'user')
        || externalGroupPrefixedRequest;
      const verifiedRequest = prefixedRequest || unprefixedRequest;
      const reactionPluginId = verifiedRequest ? context?.pluginId : undefined;
      // Keep the full event through every daemon routing/classification pass.
      // Only the post-classification execution payload is capped by the daemon.
      const data = personalSubstituteInboundLarkEvent(message);
      const { scope, anchor } = admission.replyPlan;
      const topic = scope === 'thread';
      const sessionLane = personalSubstituteSessionLaneForTurn(
        admission.readOnly, mode.personalSubstitute, message.chatType,
      );
      const personalRoutingAnchor = personalSubstituteSessionRoutingAnchor(anchor, sessionLane);
      const targetName = nonEmptyId(target.name);
      const targetOpenId = nonEmptyId(target.openId);
      const targetUserId = nonEmptyId(target.userId);
      const targetUnionId = nonEmptyId(target.unionId);
      // Freeze the same Bot read-only evidence the WS ingress fills. Daemon
      // admission recomputes the live decision and rejects any drift; omitting
      // these fields made legacy sandbox:"readonly" Bots look policy-changed on
      // every personal-bridge/native-P2P turn. `admission.readOnly` is the
      // ingress trust result that prepareSubstituteModeAdmission revalidates
      // before the gate runs, so the frozen lane matches post-admission state.
      const botReadOnly = resolveRoutingBotReadOnly(
        options.larkAppId,
        sanitizedSender.openId,
        sanitizedSender.senderType,
        admission.readOnly,
        true,
      );
      // Session restore derives the active key from persisted readOnlySessionLane
      // before the personal-substitute lane. Use the same anchor here so a
      // restarted session is owned by the continuation path, not born again.
      const runtimeRoutingAnchor = botReadOnly
        ? botReadOnlySessionRoutingAnchor(anchor, botReadOnly.lane)
        : personalRoutingAnchor;
      const substituteTrigger: NonNullable<RoutingContext['substituteTrigger']> = {
        target: {
          ...(targetName ? { name: targetName } : {}),
          ...(targetOpenId ? { openId: targetOpenId } : {}),
          ...(targetUserId ? { userId: targetUserId } : {}),
          ...(targetUnionId ? { unionId: targetUnionId } : {}),
        },
        disclosure: mode.disclosure ?? 'prefix',
        // Classification/dedup/signature above used the full original text;
        // cap only the model-facing prompt here so overflow cannot forge a
        // control command or erase a trailing signature during admission.
        promptText: truncateInboundTextForModel(
          admission.promptText,
          PLUGIN_IM_USER_BRIDGE_INBOUND_MAX_TEXT_LENGTH,
        ),
        ...(admission.customPrompt ? { customPrompt: admission.customPrompt } : {}),
        personalSubstitute: true,
        sessionLane,
        personalEvidence: {
          chatType: message.chatType,
          targetMentioned: admission.targetMentioned,
          addressesSomebodyElse: admission.addressesSomebodyElse,
          messageId,
          sender: sanitizedSender,
          gateText,
          ...(message.hasAttachments ? { hasAttachments: true } : {}),
          bridge: {
            ...bridgeGateEvidence(message, gateText),
            ...(prefixedRequest ? { prefixedRequest: true as const } : {}),
            ...(externalGroupPrefixedRequest ? { externalPrefixedRequest: true as const } : {}),
            ...(unprefixedRequest ? { unprefixedRequest: true as const } : {}),
            ...(reactionPluginId ? { reactionPluginId } : {}),
            ...(message.chatName ? { chatName: message.chatName } : {}),
            providerMessageId: providerMessageId ?? messageId,
            replyPlan: admission.replyPlan,
            ...(parentMessageId ? { parentMessageId } : {}),
            ...(message.threadId ? { threadId: message.threadId } : {}),
            ...(rootMessageId ? { rootMessageId } : {}),
            ...(message.nativeTopicRoot ? { nativeTopicRoot: true as const } : {}),
            ...(openMessageId ? { openMessageId } : {}),
            providerChatId,
            ...(openChatId ? { openChatId } : {}),
            chatId: preferredChatId,
            ...(nativeP2p ? { nativeP2p: true as const } : {}),
            ...(nativeGroup ? { nativeGroup: true as const } : {}),
          },
        },
        ownerPolicy: {
          personal: true,
          transport: nativeDirect
            ? personalSubstituteNativeP2pOwnerTransport(mode.personalSubstitute)
            : mode.personalSubstitute.transport ?? 'plugin',
          ...((verifiedRequest || nativeDirect) && mode.personalSubstitute.replyFormat
            ? { replyFormat: mode.personalSubstitute.replyFormat } : {}),
          personalOwner: {
            ...(targetOpenId ? { openId: targetOpenId } : {}),
            ...(targetUnionId ? { unionId: targetUnionId } : {}),
          },
          ...(mode.ownerSendSignature !== undefined ? { ownerSendSignature: mode.ownerSendSignature } : {}),
        },
      };
      ctx = {
        chatId,
        messageId,
        chatType: message.chatType,
        scope,
        anchor,
        runtimeRoutingAnchor,
        larkAppId: options.larkAppId,
        substituteTrigger,
        personalBridgeInbound: true,
        ...(nativeP2p ? { nativeP2pSubstituteInbound: true as const } : {}),
        ...(nativeGroup ? { nativeGroupSubstituteInbound: true as const } : {}),
        ...(message.ownerSelfChat ? { personalSubstituteSessionLane: sessionLane } : {}),
        ...(botReadOnly
          ? {
              botReadOnly,
              botReadOnlySender: {
                openId: sanitizedSender.openId,
                senderType: sanitizedSender.senderType,
              },
            }
          : {}),
        ingressAdmission: { admitted: false },
        ...(!topic && message.chatType === 'group' ? { regularGroupTopLevel: true } : {}),
        ...(!topic && admission.replyTarget.mode !== 'plain' && admission.replyTarget.rootMessageId
          ? { replyRootId: admission.replyTarget.rootMessageId } : {}),
      };
      const ownsSession = options.ownsSession(runtimeRoutingAnchor);
      if (ownsSession) await options.handleThreadReply(data, ctx);
      else await options.handleNewTopic(data, ctx);
    } catch (error) {
      if (ctx?.ingressAdmission?.admitted !== true) admission.releaseClaim();
      throw error;
    } finally {
      admission.completeClaim();
    }
  };
}

interface InboundDeliveryContext {
  pluginId: string;
  self: ImUserBridgeInboundIdentity;
  effectivePolicy?: ImUserBridgeEffectivePolicy;
  hasSelfChat?: boolean;
}

export interface PersonalSubstituteInboundPollerOptions {
  larkAppId: string;
  readConfig(): PersonalSubstituteGlobalConfig | undefined;
  enabledPluginIds(): readonly string[];
  deliver(message: ImUserBridgeInboundMessage, context: InboundDeliveryContext): Promise<void>;
  /** Whether the plugin can be read, after every attempt. */
  onIntakeState?(state: PersonalSubstituteIntakeState): void;
  /** A question was skipped because handling it kept failing. */
  onUnanswered?(question: PersonalSubstituteUnansweredQuestion): void;
  /** How long one delivery may take before it counts as failed. */
  deliveryTimeoutMs?: number;
  gateway?: ImUserBridgeGateway;
  waitSec?: number;
  reconcileIntervalMs?: number;
  /** TTL (ms) for caching a ready `/status` selection between polls (0..60_000, default 45_000). */
  statusCacheTtlMs?: number;
  /** Max age (ms) to preserve an interrupted in-flight batch across a brief config epoch switch. */
  pendingBatchMaxAgeMs?: number;
  now?: () => number;
  random?: () => number;
  sleep?(ms: number, signal: AbortSignal): Promise<boolean>;
  log?: Pick<typeof logger, 'info' | 'warn' | 'error'>;
}

/** Bounded jittered backoff for `inbound_rate_limited` / HTTP 429 responses.
 * Starts at >= 5s with jitter, caps exponential base at 60s, and always honors
 * a larger server-provided `retryAfterMs`. */
export function computeInboundRateLimitBackoffMs(
  rateLimitFailures: number,
  retryAfterMs?: number,
  random: () => number = Math.random,
): number {
  const step = Math.max(0, Math.min(4, Math.floor(rateLimitFailures) - 1));
  const rawBase = Math.min(RATE_LIMIT_BACKOFF_MAX_MS, RATE_LIMIT_BACKOFF_BASE_MS * 2 ** step);
  const sample = random();
  const unit = Number.isFinite(sample) ? Math.min(1, Math.max(0, sample)) : 0;
  const jittered = Math.min(
    RATE_LIMIT_BACKOFF_MAX_MS,
    Math.round(rawBase * (1 + unit * RATE_LIMIT_JITTER_FRACTION)),
  );
  if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
    return Math.max(jittered, Math.ceil(retryAfterMs));
  }
  return jittered;
}

function extractRateLimitFailure(error: unknown): { rateLimited: boolean; retryAfterMs?: number } {
  if (error instanceof ImUserBridgePollError) {
    return {
      rateLimited: error.code === 'inbound_rate_limited' || error.status === 429,
      retryAfterMs: error.retryAfterMs,
    };
  }
  if (error instanceof Error && error.message === 'inbound_rate_limited') {
    return { rateLimited: true };
  }
  return { rateLimited: false };
}

interface PendingInboundBatch extends InboundDeliveryContext {
  readonly ownerKey: string;
  readonly cursor: string;
  readonly capturedAtMs: number;
  messages: ImUserBridgeInboundMessage[];
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    const timer = setTimeout(() => { cleanup(); resolve(true); }, ms);
    timer.unref?.();
    const onAbort = () => { clearTimeout(timer); cleanup(); resolve(false); };
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** One selected-Bot daemon owns one long-poller. Preserve the confirmed
 * watermark across selection changes, never passing it to a different source. */
export class PersonalSubstituteInboundPoller {
  private readonly gateway: ImUserBridgeGateway;
  private readonly log: Pick<typeof logger, 'info' | 'warn' | 'error'>;
  private readonly delay: (ms: number, signal: AbortSignal) => Promise<boolean>;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly pendingBatchMaxAgeMs: number;
  private readonly reconcileIntervalMs: number;
  private readonly statusCacheTtlMs: number;
  private readonly waitSec: number;
  private desiredRunning = false;
  private stopController?: AbortController;
  private iterationController?: AbortController;
  private running?: Promise<void>;
  private reconcileTimer?: ReturnType<typeof setInterval>;
  private configKey?: string;
  private generation = 0;
  private confirmed?: { sourceId: string; ownerKey: string; cursor: string; pausedAt?: number };
  private selection?: { config: PersonalSubstituteGlobalConfig; enabled: readonly string[]; ownerKey: string };
  private cachedSelection?: { generation: number; cachedAtMs: number; expiresAtMs: number; source: PluginInboundSource };
  private pendingBatch?: PendingInboundBatch;
  private readonly failingDeliveries: FailingDeliveries;
  /** Messages after the confirmed cursor that are done with, answered or given
   * up. They come again when a later one in the same batch failed. */
  private readonly handled = new Set<string>();

  constructor(private readonly options: PersonalSubstituteInboundPollerOptions) {
    this.gateway = options.gateway ?? createImUserBridgeGateway();
    this.log = options.log ?? logger;
    this.failingDeliveries = new FailingDeliveries(PLUGIN_DELIVERY_GIVE_UP_MS, question => {
      this.log.warn(`[personal-substitute:${options.larkAppId}] skipped message=${question.messageId} after repeated delivery failures error=${question.reason}`);
      options.onUnanswered?.(question);
    });
    this.delay = options.sleep ?? abortableDelay;
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? Math.random;
    const rawMaxAge = options.pendingBatchMaxAgeMs;
    this.pendingBatchMaxAgeMs =
      typeof rawMaxAge === 'number' && Number.isFinite(rawMaxAge) && rawMaxAge >= 0
        ? rawMaxAge
        : PENDING_BATCH_DEFAULT_MAX_AGE_MS;
    const rawReconcileMs = options.reconcileIntervalMs;
    this.reconcileIntervalMs =
      typeof rawReconcileMs === 'number' && Number.isFinite(rawReconcileMs) && rawReconcileMs >= MIN_RECONCILE_INTERVAL_MS
        ? Math.floor(rawReconcileMs)
        : DEFAULT_RECONCILE_INTERVAL_MS;
    const rawStatusCacheTtlMs = options.statusCacheTtlMs;
    this.statusCacheTtlMs =
      typeof rawStatusCacheTtlMs === 'number' && Number.isFinite(rawStatusCacheTtlMs) && rawStatusCacheTtlMs >= 0
        ? Math.min(MAX_STATUS_CACHE_TTL_MS, Math.floor(rawStatusCacheTtlMs))
        : DEFAULT_STATUS_CACHE_TTL_MS;
    const rawWaitSec = options.waitSec;
    this.waitSec =
      typeof rawWaitSec === 'number' && Number.isFinite(rawWaitSec) && rawWaitSec >= MIN_POLL_WAIT_SEC
        ? Math.min(PLUGIN_IM_USER_BRIDGE_INBOUND_MAX_WAIT_SEC, Math.floor(rawWaitSec))
        : DEFAULT_POLL_WAIT_SEC;
  }

  start(): void {
    this.desiredRunning = true;
    if (this.running) return;
    this.launchLoop();
  }

  private launchLoop(): void {
    this.confirmed = undefined;
    this.configKey = undefined;
    this.selection = undefined;
    this.cachedSelection = undefined;
    this.pendingBatch = undefined;
    const stopController = new AbortController();
    this.stopController = stopController;
    const timer = setInterval(() => this.reconcile(), this.reconcileIntervalMs);
    timer.unref?.();
    this.reconcileTimer = timer;
    const runPromise = this.run(stopController.signal).finally(() => {
      clearInterval(timer);
      if (this.reconcileTimer === timer) this.reconcileTimer = undefined;
      if (this.stopController === stopController) this.stopController = undefined;
      if (this.running === runPromise) {
        this.running = undefined;
        if (this.desiredRunning) {
          this.launchLoop();
        }
      }
    });
    this.running = runPromise;
  }

  async stop(): Promise<void> {
    this.desiredRunning = false;
    const stopController = this.stopController;
    const running = this.running;
    stopController?.abort();
    this.iterationController?.abort();
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = undefined;
    }
    await running;
    if (!this.desiredRunning && !this.running) {
      this.cachedSelection = undefined;
      this.pendingBatch = undefined;
    }
  }

  reconcile(): void {
    let key = '';
    let selection: typeof this.selection;
    let active = false;
    try {
      const personal = this.options.readConfig();
      active = isActivePersonalSubstitute(personal) && personal?.targetBotAppId === this.options.larkAppId;
      if (active && personal && (personalSubstituteInboundRoute(personal, 'group') === 'plugin'
          || personalSubstituteInboundRoute(personal, 'p2p') === 'plugin')) {
        const enabled = [...new Set(this.options.enabledPluginIds())].sort();
        const ownerKey = serializePersonalSubstituteTargets(personal.targets);
        key = JSON.stringify([personalSubstituteTransport(personal), personal.inboundTransport, enabled, ownerKey, pluginInboundPolicy(personal)]);
        selection = { config: personal, enabled, ownerKey };
      } else {
        this.options.onIntakeState?.({ state: 'off' });
      }
    } catch (error) {
      // Configuration read failures fail closed and abort the old epoch rather
      // than escaping a timer callback or continuing under stale authority.
      this.log.warn(`[personal-substitute:${this.options.larkAppId}] inbound reconcile failed error=${error instanceof Error ? error.message : String(error)}`);
    }
    // A brief switch can hand the cursor back to the same reader. Do not
    // replay a long disabled interval or transfer another owner's backlog.
    if (this.confirmed) {
      const readerEnabled = selection?.enabled.includes(this.confirmed.sourceId);
      if (!readerEnabled) this.confirmed.pausedAt ??= this.now();
      if (!active || (selection && this.confirmed.ownerKey !== selection.ownerKey)
          || (this.confirmed.pausedAt !== undefined && this.isExpired(this.confirmed.pausedAt))) {
        this.confirmed = undefined;
      } else if (readerEnabled) delete this.confirmed.pausedAt;
    }
    if (key === this.configKey) return;
    this.selection = selection;
    this.configKey = key;
    this.cachedSelection = undefined;
    this.generation += 1;
    this.iterationController?.abort();
  }

  private isExpired(capturedAtMs: number): boolean {
    const nowMs = this.now();
    if (!Number.isFinite(nowMs) || !Number.isFinite(capturedAtMs)) return true;
    const age = nowMs - capturedAtMs;
    return age < 0 || age > this.pendingBatchMaxAgeMs;
  }

  private async run(stopSignal: AbortSignal): Promise<void> {
    let failures = 0;
    let rateLimitFailures = 0;
    let healthyPollsSinceRateLimit = 0;
    let lastRateLimitAtMs = Number.NaN;
    let failureGeneration = -1;
    while (!stopSignal.aborted) {
      this.reconcile();
      if (failureGeneration !== this.generation) {
        failures = 0;
        rateLimitFailures = 0;
        healthyPollsSinceRateLimit = 0;
        lastRateLimitAtMs = Number.NaN;
        failureGeneration = this.generation;
      }
      const selection = this.selection;
      if (!selection) {
        if (this.pendingBatch && this.isExpired(this.pendingBatch.capturedAtMs)) {
          this.pendingBatch = undefined;
        }
        await this.delay(1_000, stopSignal);
        continue;
      }
      const iteration = new AbortController();
      const generation = this.generation;
      const stale = () => iteration.signal.aborted || stopSignal.aborted || generation !== this.generation;
      this.iterationController = iteration;
      const onStop = () => iteration.abort();
      stopSignal.addEventListener('abort', onStop, { once: true });
      this.options.onIntakeState?.({ state: 'working' });
      let activeBatch: PendingInboundBatch | undefined;
      try {
        const nowBeforeSelect = this.now();
        const cached = this.cachedSelection;
        const cacheHit = cached
          && this.statusCacheTtlMs > 0
          && cached.generation === generation
          && Number.isFinite(nowBeforeSelect)
          && nowBeforeSelect >= cached.cachedAtMs
          && nowBeforeSelect < cached.expiresAtMs
          ? cached.source
          : undefined;
        let source = cacheHit;
        let count = cacheHit ? 1 : 0;
        let installed = !!cacheHit;
        if (!source) {
          this.cachedSelection = undefined;
          const selected = await PluginInboundSource.select(
            this.gateway, selection.enabled, selection.config, iteration.signal,
          );
          source = selected.source;
          count = selected.count;
          installed = selected.installed;
        }
        if (stale()) continue;
        if (!source) {
          this.cachedSelection = undefined;
          // Automatic selection without a plugin is complete: the owner's own
          // access reads every chat then.
          const optional = !installed && selection.config.inboundTransport === 'auto'
            && personalSubstituteTransport(selection.config) === 'platform';
          this.options.onIntakeState?.(optional ? { state: 'off' } : { state: 'stalled', problem: 'plugin_unavailable' });
          failures += 1;
          healthyPollsSinceRateLimit = 0;
          if (failures === 1 || failures % 10 === 0) {
            this.log.warn(`[personal-substitute:${this.options.larkAppId}] inbound bridge unavailable count=${count}`);
          }
          await this.delay(Math.min(30_000, 1_000 * 2 ** Math.min(failures - 1, 5)), iteration.signal);
          continue;
        }
        const pluginId = source.id;

        // Re-verify config and plugin enablement after probeStatus so a plugin
        // disabled during the probe is never polled.
        this.reconcile();
        if (stale() || !this.selection?.enabled.includes(pluginId)) continue;

        if (!cacheHit && this.statusCacheTtlMs > 0) {
          const cachedAtMs = this.now();
          if (Number.isFinite(cachedAtMs)) {
            this.cachedSelection = {
              generation,
              cachedAtMs,
              expiresAtMs: cachedAtMs + this.statusCacheTtlMs,
              source,
            };
          }
        }

        if (this.pendingBatch) {
          if (this.isExpired(this.pendingBatch.capturedAtMs)
              || this.pendingBatch.pluginId !== pluginId
              || this.pendingBatch.ownerKey !== selection.ownerKey) {
            this.pendingBatch = undefined;
          } else {
            activeBatch = this.pendingBatch;
          }
        }

        if (!activeBatch) {
          const result = await this.poll(source, selection.enabled, iteration.signal);
          this.reconcile();
          if (stale()) continue;
          const nextCursor = nonEmptyId(result.cursor);
          if (!nextCursor) {
            this.cachedSelection = undefined;
            this.options.onIntakeState?.({ state: 'stalled', problem: 'plugin_unavailable' });
            failures += 1;
            healthyPollsSinceRateLimit = 0;
            this.log.warn(`[personal-substitute:${this.options.larkAppId}] inbound poll returned empty cursor`);
            await this.delay(Math.min(30_000, 1_000 * 2 ** Math.min(failures - 1, 5)), iteration.signal);
            continue;
          }
          activeBatch = {
            pluginId,
            ownerKey: selection.ownerKey,
            self: result.self,
            effectivePolicy: source.effectivePolicy,
            hasSelfChat: source.hasSelfChat,
            cursor: nextCursor,
            capturedAtMs: this.now(),
            messages: [...result.messages],
          };
        }

        while (activeBatch.messages.length > 0) {
          if (stale()) break;
          const message = activeBatch.messages[0]!;
          if (this.handled.has(message.eventId)) { activeBatch.messages.shift(); continue; }
          const { pluginId, self, effectivePolicy, hasSelfChat } = activeBatch;
          try {
            await boundedDelivery(() => this.options.deliver(message, { pluginId, self, effectivePolicy, hasSelfChat }),
              undefined, this.options.deliveryTimeoutMs);
            this.options.onIntakeState?.({ state: 'working' });
          } catch (error) {
            if (error instanceof PersonalInboundOwnerMismatch) {
              this.options.onIntakeState?.({ state: 'stalled', problem: 'plugin_account' });
              throw error;
            }
            // Every chat shares this queue, so one message that cannot be
            // handled must not hold the others back for long.
            if (stale() || !this.failingDeliveries.giveUp({
              messageId: message.openMessageId ?? message.providerMessageId,
              eventId: message.eventId,
              ...(message.chatName ? { chatName: message.chatName } : {}),
              reason: error instanceof Error ? error.message : String(error),
            }, this.now())) {
              // Without a cursor the next poll starts at the present and would
              // miss these messages, so they are kept instead.
              if (this.confirmed?.sourceId !== pluginId) this.pendingBatch = { ...activeBatch, capturedAtMs: this.now() };
              throw error;
            }
          }
          this.handled.add(message.eventId);
          activeBatch.messages.shift();
        }
        // If a config epoch switch interrupted delivery mid-batch, never deliver
        // further messages or commit the cursor inside the stale epoch. Carry the
        // batch (remaining tail, or an already-fully-delivered watermark cursor)
        // into the new epoch, bounded by pendingBatchMaxAgeMs, ownerKey, and the
        // same pluginId, so it resumes instead of resetting to 'now' and skipping
        // messages that arrived after the batch cursor.
        if (stale()) {
          if (!stopSignal.aborted && activeBatch) {
            this.pendingBatch = activeBatch;
          }
          continue;
        }
        const commitCursor = nonEmptyId(activeBatch.cursor);
        if (commitCursor) {
          this.confirmed = { sourceId: pluginId, cursor: commitCursor, ownerKey: selection.ownerKey };
        }
        this.handled.clear();
        this.pendingBatch = undefined;
        this.options.onIntakeState?.({ state: 'ok' });
        failures = 0;
        // Do not immediately zero rate-limit escalation on a single empty 200
        // (for instance while the plugin's internal search cooldown skipped the
        // rate-limited call). Decay only after sustained healthy polls across a
        // full non-rate-limited window measured after backoff completion.
        if (rateLimitFailures > 0) {
          const nowMs = this.now();
          if (Number.isFinite(nowMs)) {
            if (!Number.isFinite(lastRateLimitAtMs) || nowMs < lastRateLimitAtMs) {
              lastRateLimitAtMs = nowMs;
            }
            healthyPollsSinceRateLimit += 1;
            if (healthyPollsSinceRateLimit >= RATE_LIMIT_HEALTHY_POLLS_TO_DECAY
                && nowMs - lastRateLimitAtMs >= RATE_LIMIT_HEALTHY_WINDOW_MS) {
              rateLimitFailures = Math.max(0, rateLimitFailures - 1);
              healthyPollsSinceRateLimit = 0;
              lastRateLimitAtMs = rateLimitFailures > 0 ? nowMs : Number.NaN;
            }
          }
        }
      } catch (error) {
        this.cachedSelection = undefined;
        if (stale()) {
          if (!stopSignal.aborted && activeBatch) {
            this.pendingBatch = activeBatch;
          }
          continue;
        }
        if (!activeBatch) this.options.onIntakeState?.({ state: 'stalled', problem: 'plugin_unavailable' });
        const rateLimit = extractRateLimitFailure(error);
        let waitMs: number;
        if (rateLimit.rateLimited) {
          rateLimitFailures = Math.min(RATE_LIMIT_MAX_FAILURES, rateLimitFailures + 1);
          healthyPollsSinceRateLimit = 0;
          waitMs = computeInboundRateLimitBackoffMs(rateLimitFailures, rateLimit.retryAfterMs, this.random);
        } else {
          failures += 1;
          healthyPollsSinceRateLimit = 0;
          waitMs = Math.min(30_000, 1_000 * 2 ** Math.min(failures - 1, 5));
        }
        this.log.warn(`[personal-substitute:${this.options.larkAppId}] inbound delivery retry error=${error instanceof Error ? error.message : String(error)}`);
        await this.delay(waitMs, iteration.signal);
        if (rateLimit.rateLimited) {
          const afterBackoffMs = this.now();
          lastRateLimitAtMs = Number.isFinite(afterBackoffMs) ? afterBackoffMs : Number.NaN;
        }
        // An epoch switch can land while the backoff wait is in flight. The
        // failed message stays at the head (shift runs only after a successful
        // deliver), so hand the batch to the new epoch; otherwise reconcile's
        // next poll might otherwise miss the unacknowledged tail.
        if (stale()) {
          if (!stopSignal.aborted && activeBatch) {
            this.pendingBatch = activeBatch;
          }
          continue;
        }
      } finally {
        stopSignal.removeEventListener('abort', onStop);
        if (this.iterationController === iteration) this.iterationController = undefined;
      }
    }
  }

  private async poll(
    source: PersonalSubstituteInboundSource,
    enabledPluginIds: readonly string[],
    signal: AbortSignal,
  ): Promise<ImUserBridgeInboundPollResponse> {
    const request = {
      platform: 'lark',
      sessionId: `personal-substitute:${this.options.larkAppId}`,
      since: this.confirmed?.sourceId === source.id ? this.confirmed.cursor : 'now',
      waitSec: this.waitSec,
      limit: 100,
    };
    if (source instanceof PluginInboundSource) {
      const outcome = await this.gateway.pollInbound(
        'lark',
        source.effectivePolicy ? { ...request, effectivePolicy: source.effectivePolicy } : request,
        { enabledPluginIds, bridgePluginId: source.id, signal },
      );
      if (!outcome.ok) {
        throw new ImUserBridgePollError(outcome.code, {
          status: outcome.status,
          retryAfterMs: outcome.retryAfterMs,
        });
      }
      return outcome.result;
    }
    return source.poll(request, signal);
  }
}
