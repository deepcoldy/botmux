import { topicDecision } from './guest-governance/ingress.js';
import { createHash } from 'node:crypto';
import { getBot } from '../bot-registry.js';
import { logger } from '../utils/logger.js';
import {
  isPersonalSubstituteChatPaused,
  isPersonalSubstituteOwnerMessage,
  notePersonalSubstituteOwnerSpokeAliases,
  personalSubstituteOwnerSpokeAt,
  setPersonalSubstituteChatPaused,
} from '../services/personal-substitute-state-store.js';
import {
  isActivePersonalSubstitute,
  evaluatePersonalSubstituteGate,
  isPersonalSubstituteOwnerSender,
  personalSubstituteTargetMatchesSender,
  personalSubstituteTrustAdmission,
  type EffectivePersonalSubstituteMode,
  type EffectiveSubstituteMode,
  type PersonalSubstituteGateResult,
} from './personal-substitute-runtime.js';
import { personalSubstituteTransport, type PersonalSubstituteGlobalConfig } from './personal-substitute-config.js';
import {
  personalSubstituteSessionLaneForReadOnly,
  personalSubstituteSessionRoutingAnchor,
} from './personal-substitute-session-lane.js';
import {
  createImUserBridgeGateway,
  type ImUserBridgeGateway,
} from './plugins/im-user-bridge/gateway.js';
import {
  PLUGIN_IM_USER_BRIDGE_INBOUND_MAX_TEXT_LENGTH,
  truncateInboundTextForModel,
  type ImUserBridgeInboundIdentity,
  type ImUserBridgeInboundMessage,
  type ImUserBridgeInboundPollResponse,
} from './plugins/im-user-bridge/protocol.js';
import type { RoutingContext } from '../im/lark/event-dispatcher.js';
import { buildWorkflowGrillPrompt } from '../im/lark/workflow-slash-command.js';

const DEDUP_TTL_MS = 10 * 60_000;
const DEDUP_FALLBACK_BUCKET_MS = 60_000;
const DEDUP_MAX_ENTRIES = 8_192;
const PENDING_BATCH_DEFAULT_MAX_AGE_MS = 60_000;

type DedupSource = 'bot-ws' | 'user-bridge';
type DedupSettlement = 'delivered' | 'ignored';
type DedupEntry = { expiresAt: number; sources: number; eventId?: string; owner?: symbol; settlement?: DedupSettlement };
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

  constructor(private readonly maxEntries = DEDUP_MAX_ENTRIES) {}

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
    this.prune(now);
    const ids = [
      ...[...new Set(input.messageIds?.filter((id): id is string => !!id) ?? [])]
        .map(id => `id\0${id}`),
      ...(input.eventId ? [`event\0${input.eventId}`] : []),
    ];
    const fingerprint = createHash('sha256')
      .update(input.chatId).update('\0').update(input.senderId).update('\0')
      .update(input.text.replace(/\s+/gu, ' ').trim().toLowerCase()).digest('hex');
    const fallback = `fallback\0${input.larkAppId}\0${Math.floor(input.createdAtMs / DEDUP_FALLBACK_BUCKET_MS)}\0${fingerprint}`;
    const sourceBit = input.source === 'bot-ws' ? 1 : 2;
    const isPending = (entry: DedupEntry) => entry.owner !== undefined && this.pendingOwners.has(entry.owner);
    const canOverride = (entry: DedupEntry) => overrideIgnored && entry.settlement === 'ignored' && !isPending(entry);
    for (const key of ids) {
      const existing = this.entries.get(key);
      if (existing && existing.expiresAt > now && !canOverride(existing)) {
        return { claimed: false, duplicatePending: isPending(existing) };
      }
    }
    const previousFallback = this.entries.get(fallback);
    const distinctProviderEvent = !!(input.eventId && previousFallback?.eventId
      && input.eventId !== previousFallback.eventId);
    if (previousFallback && previousFallback.expiresAt > now && !canOverride(previousFallback)
        && (previousFallback.sources & sourceBit) === 0 && !distinctProviderEvent) {
      previousFallback.sources |= sourceBit;
      previousFallback.expiresAt = now + DEDUP_TTL_MS;
      previousFallback.eventId ??= input.eventId;
      for (const id of ids) this.set(id, {
        expiresAt: now + DEDUP_TTL_MS, sources: 3, owner: previousFallback.owner,
        ...(previousFallback.settlement ? { settlement: previousFallback.settlement } : {}),
      });
      return { claimed: false, duplicatePending: isPending(previousFallback) };
    }
    const expiresAt = now + DEDUP_TTL_MS;
    for (const id of ids) this.set(id, { expiresAt, sources: 3, owner });
    this.set(fallback, {
      expiresAt,
      sources: previousFallback?.sources ? previousFallback.sources | sourceBit : sourceBit,
      ...(previousFallback?.eventId ?? input.eventId ? { eventId: previousFallback?.eventId ?? input.eventId } : {}),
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
  let text = rawText.trimStart();
  const names = [...new Set(mentions.map(mention => mention.name?.trim()).filter((name): name is string => !!name))]
    .sort((a, b) => b.length - a.length);
  let removed = true;
  while (removed) {
    removed = false;
    for (const name of names) {
      const token = `@${name}`;
      if (!text.startsWith(token)) continue;
      const rest = text.slice(token.length);
      // A longer display name beginning with the same bytes is a different mention.
      if (rest && !/^\s/u.test(rest) && !rest.startsWith('/') && !rest.startsWith('!')) continue;
      text = rest.trimStart();
      removed = true;
      break;
    }
  }
  return text;
}

export interface PersonalSubstituteInboundAdmissionDeps {
  dedup?: PersonalSubstituteMessageDedupLedger;
  isKnownOwnerEcho?(chatIds: readonly string[], messageIds: readonly string[]): boolean;
  isPaused?(chatIds: readonly string[]): boolean;
  ownerSpokeAt?(chatIds: readonly string[]): number | undefined;
  noteOwnerSpoke?(chatIds: readonly string[], eventAt: number): void;
  setPaused?(chatIds: readonly string[], paused: boolean): void;
  /** Selected-Bot identity in the authenticated bridge's own mention projection. */
  isDirectBotMention?(message: ImUserBridgeInboundMessage): boolean;
  now?: () => number;
}

export type PersonalSubstituteInboundAdmission =
  | { ok: false; reason: 'duplicate' | 'duplicate_pending' | 'external_blocked' | 'topic_disabled' | 'paused' | 'resumed' | 'ordinary_bot_mention'; gate?: PersonalSubstituteGateResult }
  | { ok: false; reason: PersonalSubstituteGateResult['reason']; gate: PersonalSubstituteGateResult }
  | {
      ok: true;
      gate: PersonalSubstituteGateResult;
      promptText: string;
      customPrompt?: string;
      readOnly: boolean;
      chatId: string;
      replyTarget: { mode: 'plain' | 'quote' | 'thread'; rootMessageId?: string };
      senderName?: string;
      /** Roll back only a delivery that failed before durable admission. */
      releaseClaim(): void;
      /** Settle every normal or post-admission outcome. */
      completeClaim(settlement?: 'delivered' | 'ignored'): void;
    };

function defaultEcho(chatIds: readonly string[], messageIds: readonly string[], larkAppId: string): boolean {
  return messageIds.some(messageId => chatIds.some(chatId => isPersonalSubstituteOwnerMessage(larkAppId, chatId, messageId)));
}

/** Pure routing policy plus injected durable-state adapters. No Bot OpenAPI is
 * consulted: the personal bridge envelope is the sole authority for this turn. */
export function admitPersonalSubstituteInboundMessage(input: {
  larkAppId: string;
  message: ImUserBridgeInboundMessage;
  mode: EffectivePersonalSubstituteMode;
  deps?: PersonalSubstituteInboundAdmissionDeps;
}): PersonalSubstituteInboundAdmission {
  const { message, mode, larkAppId } = input;
  const deps = input.deps ?? {};
  const now = deps.now?.() ?? Date.now();
  const chatIds = [...new Set([message.openChatId, message.providerChatId, message.chatId]
    .filter((chatId): chatId is string => !!chatId))];
  const messageIds = [...new Set([message.openMessageId, message.providerMessageId]
    .filter((messageId): messageId is string => !!messageId))];
  const senderId = message.sender.openId ?? message.sender.userId ?? message.sender.unionId
    ?? (message.sender.isSelf ? 'self' : message.sender.name ?? 'unknown');
  const stripped = stripLeadingMentionNames(message.text, message.mentions);
  const claim = (deps.dedup ?? personalSubstituteMessageDedup(larkAppId)).claimWithLease({
    larkAppId,
    source: 'user-bridge',
    chatId: message.openChatId ?? message.providerChatId,
    senderId,
    text: stripped,
    createdAtMs: message.createdAtMs,
    eventId: message.eventId,
    messageIds,
  }, now);
  if (!claim.claimed) {
    return { ok: false, reason: claim.duplicatePending ? 'duplicate_pending' : 'duplicate' };
  }
  let handedOff = false;

  try {
    const ownerSender = isPersonalSubstituteOwnerSender(mode, message.sender);
    const knownOwnerEcho = deps.isKnownOwnerEcho
      ? deps.isKnownOwnerEcho(chatIds, messageIds)
      : defaultEcho(chatIds, messageIds, larkAppId);
    const targetMentioned = message.mentions.some(mention => mention.isSelf === true
      || mode.targets.some(target => personalSubstituteTargetMatchesSender(target, mention)));
    const gate = evaluatePersonalSubstituteGate({
      mode,
      chatType: message.chatType,
      chatId: message.openChatId ?? message.providerChatId,
      chatIds,
      sender: message.sender,
      text: stripped,
      keywordText: stripped,
      targetMentioned,
      manualPaused: deps.isPaused?.(chatIds) ?? chatIds.some(chatId => isPersonalSubstituteChatPaused(larkAppId, chatId)),
      ownerSpokeAt: deps.ownerSpokeAt?.(chatIds)
        ?? chatIds.map(chatId => personalSubstituteOwnerSpokeAt(larkAppId, chatId)).find(value => value !== undefined),
      now,
      knownOwnerEcho,
      hasAttachments: message.hasAttachments,
    });
    if (ownerSender && gate.reason !== 'signed_owner_message') {
      if (deps.noteOwnerSpoke) deps.noteOwnerSpoke(chatIds, message.createdAtMs);
      else notePersonalSubstituteOwnerSpokeAliases(larkAppId, chatIds, message.createdAtMs, now);
    }
    if (gate.reason === 'signed_owner_message') return { ok: false, reason: gate.reason, gate };

    const normalizedCommand = stripped.trim().toLowerCase();
    if (ownerSender && mode.personalSubstitute.pauseCommand && normalizedCommand === mode.personalSubstitute.pauseCommand) {
      if (deps.setPaused) deps.setPaused(chatIds, true);
      else for (const chatId of chatIds) setPersonalSubstituteChatPaused(larkAppId, chatId, true);
      return { ok: false, reason: 'paused', gate };
    }
    if (ownerSender && mode.personalSubstitute.resumeCommand && normalizedCommand === mode.personalSubstitute.resumeCommand) {
      if (deps.setPaused) deps.setPaused(chatIds, false);
      else for (const chatId of chatIds) setPersonalSubstituteChatPaused(larkAppId, chatId, false);
      return { ok: false, reason: 'resumed', gate };
    }
    // Direct @Bot is an ordinary identity decision on both transports. Only
    // the new mentionless/unprefixed mode needs this guard; @Bot + @target
    // remains an explicit substitute hand-off. Release rather than settle the
    // bridge lease so the ordinary WS route can claim and deliver exactly once.
    if (message.chatType === 'group'
        && mode.personalSubstitute.requireMention === false
        && mode.personalSubstitute.triggerPrefixes?.length === 0
        && !targetMentioned
        && deps.isDirectBotMention?.(message) === true) {
      claim.release();
      return { ok: false, reason: 'ordinary_bot_mention', gate };
    }
    if (!gate.ok) {
      claim.complete('ignored');
      return { ok: false, reason: gate.reason, gate };
    }
    if (message.chatMode === 'topic' && mode.personalSubstitute.topicGroups === false) {
      claim.complete('ignored');
      return { ok: false, reason: 'topic_disabled', gate };
    }
    const trust = personalSubstituteTrustAdmission(
      mode.personalSubstitute,
      { external: message.isExternal },
      { ownerSender },
    );
    if (!trust.allow) {
      claim.complete('ignored');
      return { ok: false, reason: 'external_blocked', gate };
    }

    const replyMessageId = message.openMessageId ?? message.providerMessageId;
    const replyTarget = message.chatMode === 'topic'
      ? {
          mode: 'thread' as const,
          rootMessageId: message.rootMessageId ?? message.parentMessageId ?? replyMessageId,
        }
      : message.chatType === 'p2p' && mode.personalSubstitute.replyMode === 'thread'
        ? { mode: 'plain' as const }
        : mode.personalSubstitute.replyMode === 'thread'
          ? { mode: 'thread' as const, rootMessageId: replyMessageId }
          : { mode: 'quote' as const, rootMessageId: replyMessageId };
    handedOff = true;
    return {
      ok: true,
      gate,
      promptText: gate.promptText!,
      ...(gate.customPrompt ? { customPrompt: gate.customPrompt } : {}),
      readOnly: trust.readOnly,
      chatId: message.openChatId ?? message.providerChatId,
      replyTarget,
      ...(message.sender.name ? { senderName: message.sender.name } : {}),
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
  return {
    schema: '2.0',
    header: { event_id: message.eventId, event_type: 'im.message.receive_v1' },
    sender: {
      sender_id: {
        ...(message.sender.openId ? { open_id: message.sender.openId } : {}),
        ...(message.sender.userId ? { user_id: message.sender.userId } : {}),
        ...(message.sender.unionId ? { union_id: message.sender.unionId } : {}),
      },
      sender_type: message.sender.senderType,
      ...(message.sender.name ? { sender_name: message.sender.name } : {}),
    },
    message: {
      message_id: message.openMessageId ?? message.providerMessageId,
      chat_id: message.openChatId ?? message.providerChatId,
      chat_type: message.chatType,
      message_type: 'text',
      ...(message.forwarded ? { forwarded: true } : {}),
      content: JSON.stringify({ text: message.text }),
      create_time: String(message.createdAtMs),
      ...(message.rootMessageId ? { root_id: message.rootMessageId } : {}),
      ...(message.parentMessageId ? { parent_id: message.parentMessageId } : {}),
      ...(message.threadId ? { thread_id: message.threadId } : {}),
      mentions: message.mentions.map(mention => ({
        ...(mention.key ? { key: mention.key } : {}),
        ...(mention.name ? { name: mention.name } : {}),
        id: {
          ...(mention.openId ? { open_id: mention.openId } : {}),
          ...(mention.userId ? { user_id: mention.userId } : {}),
          ...(mention.unionId ? { union_id: mention.unionId } : {}),
        },
      })),
    },
    __personalSubstituteInbound: true,
  };
}

export interface PersonalSubstituteInboundDeliveryOptions {
  larkAppId: string;
  resolveMode(): EffectiveSubstituteMode | undefined;
  ownsSession(anchor: string): boolean;
  handleGuestDecision?: (id: string | undefined, input: import('./guest-governance/ledger.js').DecisionInput) => Promise<boolean>;
  handleThreadReply(data: any, ctx: RoutingContext): Promise<void>;
  handleNewTopic(data: any, ctx: RoutingContext): Promise<void>;
  admissionDeps?: PersonalSubstituteInboundAdmissionDeps;
  log?: Pick<typeof logger, 'info'>;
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

/** Route one authenticated bridge message through the ordinary daemon ingress.
 * The claim is rolled back only when the route throws before its shared ingress
 * box records durable admission; post-admission UX failures must not requeue it. */
export function createPersonalSubstituteInboundDelivery(
  options: PersonalSubstituteInboundDeliveryOptions,
): (message: ImUserBridgeInboundMessage) => Promise<void> {
  const log = options.log ?? logger;
  const isDirectBotMention = options.admissionDeps?.isDirectBotMention ?? ((message: ImUserBridgeInboundMessage) => {
    try {
      const botOpenId = getBot(options.larkAppId).botOpenId;
      return !!botOpenId && message.mentions.some(mention => mention.openId === botOpenId);
    } catch {
      return false;
    }
  });
  return async (message) => {
    const mode = options.resolveMode();
    if (!mode?.personalSubstitute || personalSubstituteTransport(mode.personalSubstitute) !== 'plugin') return;
    const tiered = mode.personalSubstitute.tieredAccessEnabled === true;
    if (tiered) {
      if (message.forwarded || message.isExternal || message.sender.senderType !== 'user' || !message.sender.openId) return;
      const reply = topicDecision(options.larkAppId, personalSubstituteInboundLarkEvent(message));
      if (reply) {
        const owner = message.sender.isSelf && isPersonalSubstituteOwnerSender(mode, message.sender);
        if ((!owner && reply.input.decision !== 'cancel') || message.hasAttachments || message.mentions.length
            || isPersonalSubstituteOwnerMessage(options.larkAppId, reply.input.chatId, reply.input.messageId!)) return;
        if (await options.handleGuestDecision?.(reply.id, reply.input) || !owner) return;
      }
    }
    const admission = admitPersonalSubstituteInboundMessage({
      larkAppId: options.larkAppId,
      message,
      mode,
      deps: { ...options.admissionDeps, isDirectBotMention },
    });
    if (!admission.ok) {
      if (admission.reason === 'duplicate_pending') {
        throw new Error('personal substitute message is still being admitted by Bot WS');
      }
      if (admission.reason === 'paused' || admission.reason === 'resumed') {
        log.info(`[personal-substitute:${options.larkAppId}] ${admission.reason} chat=${message.openChatId ?? message.providerChatId}`);
      }
      return;
    }

    let ctx: RoutingContext | undefined;
    try {
      const target = mode.targets.find(item => !item.appId && (item.openId || item.userId || item.unionId));
      if (!target) return;
      const messageId = message.openMessageId ?? message.providerMessageId;
      const chatId = admission.chatId;
      const gateText = stripLeadingMentionNames(message.text, message.mentions);
      // Keep the full event through every daemon routing/classification pass.
      // Only the post-classification execution payload is capped by the daemon.
      const data = personalSubstituteInboundLarkEvent(message);
      const topic = message.chatMode === 'topic' || tiered;
      const scope: RoutingContext['scope'] = topic ? 'thread' : 'chat';
      const anchor = tiered ? message.rootMessageId || message.parentMessageId || messageId
        : topic ? admission.replyTarget.rootMessageId ?? messageId : chatId;
      const sessionLane = personalSubstituteSessionLaneForReadOnly(admission.readOnly, tiered);
      const runtimeRoutingAnchor = personalSubstituteSessionRoutingAnchor(anchor, sessionLane);
      const substituteTrigger: NonNullable<RoutingContext['substituteTrigger']> = {
        target: {
          ...(target.name ? { name: target.name } : {}),
          ...(target.openId ? { openId: target.openId } : {}),
          ...(target.userId ? { userId: target.userId } : {}),
          ...(target.unionId ? { unionId: target.unionId } : {}),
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
          targetMentioned: message.mentions.some(mention => mention.isSelf === true
            || mode.targets.some(candidate => !candidate.appId && (
              (candidate.openId && candidate.openId === mention.openId)
              || (candidate.userId && candidate.userId === mention.userId)
              || (candidate.unionId && candidate.unionId === mention.unionId)
            ))),
          messageId,
          sender: message.sender,
          gateText,
          keywordText: gateText,
          ...(message.hasAttachments ? { hasAttachments: true } : {}),
          bridge: {
            external: message.isExternal,
            chatMode: message.chatMode,
            ...(message.chatName ? { chatName: message.chatName } : {}),
            providerMessageId: message.providerMessageId,
            ...(message.openMessageId ? { openMessageId: message.openMessageId } : {}),
            providerChatId: message.providerChatId,
            ...(message.openChatId ? { openChatId: message.openChatId } : {}),
            chatId: message.chatId,
          },
        },
        ownerPolicy: {
          personal: true,
          transport: mode.personalSubstitute.transport ?? 'plugin',
          personalOwner: {
            ...(target.openId ? { openId: target.openId } : {}),
            ...(target.unionId ? { unionId: target.unionId } : {}),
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
        ...(tiered ? { tieredSubstitute: true as const, personalSubstituteSessionLane: sessionLane } : {}),
        ingressAdmission: { admitted: false },
        ...(!topic && message.chatType === 'group' ? { regularGroupTopLevel: true } : {}),
        ...(!topic && admission.replyTarget.mode !== 'plain' && admission.replyTarget.rootMessageId
          ? { replyRootId: admission.replyTarget.rootMessageId } : {}),
      };
      const ownsSession = options.ownsSession(runtimeRoutingAnchor);
      if (topic && ownsSession && mode.personalSubstitute.topicActiveSessionTrigger === false) {
        admission.completeClaim('ignored');
        return;
      }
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

export interface PersonalSubstituteInboundPollerOptions {
  larkAppId: string;
  readConfig(): PersonalSubstituteGlobalConfig | undefined;
  enabledPluginIds(): readonly string[];
  deliver(message: ImUserBridgeInboundMessage, context: {
    pluginId: string;
    self: ImUserBridgeInboundIdentity;
  }): Promise<void>;
  gateway?: ImUserBridgeGateway;
  waitSec?: number;
  reconcileIntervalMs?: number;
  /** Max age (ms) to preserve an interrupted in-flight batch across a brief config epoch switch. */
  pendingBatchMaxAgeMs?: number;
  now?: () => number;
  sleep?(ms: number, signal: AbortSignal): Promise<boolean>;
  log?: Pick<typeof logger, 'info' | 'warn' | 'error'>;
}

interface PendingInboundBatch {
  readonly pluginId: string;
  readonly self: ImUserBridgeInboundIdentity;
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

/** One selected-Bot daemon owns one long-poller. Cursor `now` is used only when
 * the selected target/plugin set changes; ordinary reconnects retain the last
 * acknowledged cursor and never replay pre-start history. */
export class PersonalSubstituteInboundPoller {
  private readonly gateway: ImUserBridgeGateway;
  private readonly log: Pick<typeof logger, 'info' | 'warn' | 'error'>;
  private readonly delay: (ms: number, signal: AbortSignal) => Promise<boolean>;
  private readonly now: () => number;
  private readonly pendingBatchMaxAgeMs: number;
  private stopController?: AbortController;
  private iterationController?: AbortController;
  private running?: Promise<void>;
  private reconcileTimer?: ReturnType<typeof setInterval>;
  private configKey?: string;
  private generation = 0;
  private cursor = 'now';
  private pendingBatch?: PendingInboundBatch;

  constructor(private readonly options: PersonalSubstituteInboundPollerOptions) {
    this.gateway = options.gateway ?? createImUserBridgeGateway();
    this.log = options.log ?? logger;
    this.delay = options.sleep ?? abortableDelay;
    this.now = options.now ?? (() => Date.now());
    const rawMaxAge = options.pendingBatchMaxAgeMs;
    this.pendingBatchMaxAgeMs =
      typeof rawMaxAge === 'number' && Number.isFinite(rawMaxAge) && rawMaxAge >= 0
        ? rawMaxAge
        : PENDING_BATCH_DEFAULT_MAX_AGE_MS;
  }

  start(): void {
    if (this.running) return;
    this.cursor = 'now';
    this.configKey = undefined;
    this.pendingBatch = undefined;
    this.stopController = new AbortController();
    this.reconcileTimer = setInterval(() => this.reconcile(), this.options.reconcileIntervalMs ?? 1_000);
    this.reconcileTimer.unref?.();
    this.running = this.run(this.stopController.signal).finally(() => {
      this.running = undefined;
      if (this.reconcileTimer) clearInterval(this.reconcileTimer);
      this.reconcileTimer = undefined;
    });
  }

  async stop(): Promise<void> {
    this.stopController?.abort();
    this.iterationController?.abort();
    if (this.reconcileTimer) clearInterval(this.reconcileTimer);
    this.reconcileTimer = undefined;
    await this.running;
    this.pendingBatch = undefined;
  }

  reconcile(): void {
    let key = '';
    try {
      const personal = this.options.readConfig();
      const active = isActivePersonalSubstitute(personal) && personal?.targetBotAppId === this.options.larkAppId
        && personalSubstituteTransport(personal) === 'plugin';
      key = active
        ? `${this.options.larkAppId}\0${[...new Set(this.options.enabledPluginIds())].sort().join('\0')}`
        : '';
    } catch (error) {
      // Configuration read failures fail closed and abort the old epoch rather
      // than escaping a timer callback or continuing under stale authority.
      this.log.warn(`[personal-substitute:${this.options.larkAppId}] inbound reconcile failed error=${error instanceof Error ? error.message : String(error)}`);
    }
    if (key === this.configKey) return;
    this.configKey = key;
    this.generation += 1;
    this.cursor = 'now';
    this.iterationController?.abort();
  }

  private async run(stopSignal: AbortSignal): Promise<void> {
    let failures = 0;
    let failureGeneration = -1;
    while (!stopSignal.aborted) {
      this.reconcile();
      if (failureGeneration !== this.generation) {
        failures = 0;
        failureGeneration = this.generation;
      }
      if (!this.configKey) {
        if (this.pendingBatch && this.now() - this.pendingBatch.capturedAtMs > this.pendingBatchMaxAgeMs) {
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
      let activeBatch: PendingInboundBatch | undefined;
      try {
        const snapshot = await this.gateway.probeStatus('lark', this.options.enabledPluginIds(), { signal: iteration.signal });
        if (stale()) continue;
        const ready = snapshot.bridges.filter(entry => entry.ready && entry.authenticated
          && entry.capabilities.includes('send') && entry.capabilities.includes('inbound'));
        if (ready.length !== 1) {
          failures += 1;
          if (failures === 1 || failures % 10 === 0) {
            this.log.warn(`[personal-substitute:${this.options.larkAppId}] inbound bridge unavailable count=${ready.length}`);
          }
          await this.delay(Math.min(30_000, 1_000 * 2 ** Math.min(failures - 1, 5)), iteration.signal);
          continue;
        }
        const pluginId = ready[0].pluginId;

        if (this.pendingBatch) {
          const expired = this.now() - this.pendingBatch.capturedAtMs > this.pendingBatchMaxAgeMs;
          if (expired || this.pendingBatch.pluginId !== pluginId) {
            this.pendingBatch = undefined;
          } else {
            activeBatch = this.pendingBatch;
          }
        }

        if (!activeBatch) {
          const outcome = await this.gateway.pollInbound('lark', {
            platform: 'lark',
            sessionId: `personal-substitute:${this.options.larkAppId}`,
            since: this.cursor,
            waitSec: this.options.waitSec ?? 20,
            limit: 100,
          }, {
            enabledPluginIds: this.options.enabledPluginIds(),
            bridgePluginId: pluginId,
            signal: iteration.signal,
          });
          if (stale()) continue;
          if (!outcome.ok) {
            failures += 1;
            this.log.warn(`[personal-substitute:${this.options.larkAppId}] inbound poll failed code=${outcome.code}`);
            await this.delay(Math.min(30_000, 1_000 * 2 ** Math.min(failures - 1, 5)), iteration.signal);
            continue;
          }
          const result: ImUserBridgeInboundPollResponse = outcome.result;
          activeBatch = {
            pluginId,
            self: result.self,
            cursor: result.cursor,
            capturedAtMs: this.now(),
            messages: [...result.messages],
          };
        }

        while (activeBatch.messages.length > 0) {
          if (stale()) break;
          const message = activeBatch.messages[0]!;
          await this.options.deliver(message, { pluginId: activeBatch.pluginId, self: activeBatch.self });
          activeBatch.messages.shift();
        }
        // If a config epoch switch interrupted delivery mid-batch, never deliver
        // further messages or commit the cursor inside the stale epoch. Carry the
        // batch (remaining tail, or an already-fully-delivered watermark cursor)
        // into the new epoch, bounded by pendingBatchMaxAgeMs and the same
        // pluginId, so it resumes instead of resetting to 'now' and skipping
        // messages that arrived after the batch cursor.
        if (stale()) {
          if (!stopSignal.aborted && activeBatch) {
            this.pendingBatch = activeBatch;
          }
          continue;
        }
        this.cursor = activeBatch.cursor;
        this.pendingBatch = undefined;
        failures = 0;
      } catch (error) {
        if (stale()) {
          if (!stopSignal.aborted && activeBatch) {
            this.pendingBatch = activeBatch;
          }
          continue;
        }
        failures += 1;
        this.log.warn(`[personal-substitute:${this.options.larkAppId}] inbound delivery retry error=${error instanceof Error ? error.message : String(error)}`);
        await this.delay(Math.min(30_000, 1_000 * 2 ** Math.min(failures - 1, 5)), iteration.signal);
        // An epoch switch can land while the backoff wait is in flight. The
        // failed message stays at the head (shift runs only after a successful
        // deliver), so hand the batch to the new epoch; otherwise reconcile's
        // 'now' reset would skip every undelivered head message.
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
}
