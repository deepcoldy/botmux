import { createHash } from 'node:crypto';
import { PersonalSubstituteNativeP2pStore } from '../services/personal-substitute-native-p2p-store.js';
import { recordNativeP2pSettlement } from '../services/session-store.js';
import { config } from '../config.js';
import { PersonalSubstituteReminders, reminderEligible } from './personal-substitute-reminder.js';
import { sanitizePersonalAnswer, signedPersonalText } from './personal-substitute-sanitize.js';
import { personalFlatMarkdown } from './personal-substitute-card.js';
import { outputDeliveryJournal, type PersonalDeliveryPhase } from '../services/output-delivery-journal.js';
import { matchesPersonalPeer, personalBridgeAudience, planPersonalReplyForAdmission, samePersonalTarget } from './personal-substitute-reply-plan.js';
import { getBot, type BotConfig } from '../bot-registry.js';
import type { GlobalConfig } from '../global-config.js';
import type { FrozenSessionReplyTarget, SubstituteOwnerTurnPolicy } from '../types.js';
import { appendOwnerSendSignature } from './owner-send-signature.js';
import { resolveEffectivePluginIds } from './plugins/effective.js';
import {
  createImUserBridgeGateway,
  type ImUserBridgeGateway,
} from './plugins/im-user-bridge/gateway.js';
import { logger } from '../utils/logger.js';
import type { OutputProviderEffectHooks, OutputProviderRequestIdentity } from '../services/output-delivery-journal.js';
import { PLUGIN_IM_USER_BRIDGE_REQUEST_MAX_BYTES, type ImUserBridgeAttachment, type ImUserBridgeSendRequest } from './plugins/im-user-bridge/protocol.js';
import {
  DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE,
  DEFAULT_PROGRESS_REMINDER_SEC,
  boundOwner,
  hasFixedSelfChatSignature,
  requiresPersonalSubstitutePrefix,
  personalSubstituteNativeP2pActive,
  personalSubstituteNativeP2pOwnerTransport,
  personalSubstituteNativeGroupActive,
  ownerBangChatAllowed,
  personalSubstituteScopeRejection,
  personalSubstituteTransport,
  validProgressReminderSec,
} from './personal-substitute-config.js';
import { isPersonalSubstituteChatPaused, notePersonalSubstituteOwnerMessageAliases } from '../services/personal-substitute-state-store.js';
import { isSubstituteEnabledForChat } from '../services/substitute-chat-toggle-store.js';
import {
  sendSubstituteOwnerPlatform,
  type SubstituteOwnerPlatformSendDeps,
} from './substitute-owner-platform-send.js';
import { personalSubstituteInboundRoute, usesAllInternalGroups } from './personal-substitute-inbound-source.js';
import {
  sendOwnerTextViaPrivateBot,
  type OwnerBotUserDeps,
} from './owner-bot-user-send.js';
import { personalSubstituteNativeP2pOwner } from './personal-substitute-config.js';
import { isNativeTopicId } from './native-topic-id.js';
import { evaluateNativeOwnerSendGate } from './native-owner-send-policy.js';
import { applyGuestToolPolicyToPersonalSubstitute } from './guest-tool-policy.js';

export class SubstituteOwnerSendError extends Error {
  readonly code: string;
  readonly pluginId?: string;
  uncertain = false;

  constructor(code: string, pluginId?: string) {
    super(`substitute_owner_send_failed:${code}`);
    this.name = 'SubstituteOwnerSendError';
    this.code = code;
    this.pluginId = pluginId;
  }
}

export interface SubstituteOwnerFinalInput {
  bot: Pick<BotConfig, 'larkAppId' | 'larkAppSecret' | 'plugins' | 'steward' | 'substituteMode' | 'brand' | 'openApiBaseUrl' | 'larkTransport' | 'clientAssertion' | 'nativeOwnerSendEnabled' | 'guestToolPolicy'>;
  global: Pick<GlobalConfig, 'plugins' | 'personalSubstitute'>;
  sessionId: string;
  chatId: string;
  target: FrozenSessionReplyTarget;
  text: string;
  attachments?: ImUserBridgeAttachment[];
  /** Frozen per-turn authority; old persisted turns without it use legacy config. */
  ownerPolicy?: SubstituteOwnerTurnPolicy;
  clientRequestId: string;
  phase?: PersonalDeliveryPhase;
  gateway?: ImUserBridgeGateway;
  /** Injectable platform transport seams; production uses the real grant/HTTP clients. */
  platform?: Partial<SubstituteOwnerPlatformSendDeps>;
  /** Injectable private-Bot user-token transport; used only by native P2P. */
  privateBot?: OwnerBotUserDeps;
  effectHooks?: OutputProviderEffectHooks;
  /** Production passes a fresh global reader so the provider-effect fence also
   * rejects a target switch that happened while the gateway was waiting. */
  readLiveGlobal?: () => Pick<GlobalConfig, 'plugins' | 'personalSubstitute'>;
  assertCurrent?: (options?: { allowPausedDeliveredAdoption?: boolean }) => void;
  signal?: AbortSignal;
}

function substituteOwnerSendSignature(input: SubstituteOwnerFinalInput): string | undefined {
  const mode = input.bot.substituteMode;
  // A substitute-specific signature overrides the steward default. There is
  // exactly one append layer, so either a matching steward default or an
  // already-present trailing substitute signature remains idempotent.
  return input.ownerPolicy?.personal === true
    ? input.ownerPolicy.ownerSendSignature ?? DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE
    : input.ownerPolicy
      ? input.ownerPolicy.ownerSendSignature ?? input.bot.steward?.ownerSendSignature
      : mode?.ownerSendSignature ?? input.bot.steward?.ownerSendSignature;
}

function ownerSendPayload(input: SubstituteOwnerFinalInput): ImUserBridgeSendRequest {
  const target = input.target;
  const signature = substituteOwnerSendSignature(input);
  const policy = input.ownerPolicy;
  const parts = policy?.personal ? sanitizePersonalAnswer(input.text, signature,
    [policy.personalOwner?.openId, policy.personalOwner?.unionId, policy.personalBridge?.source?.senderOpenId]
      .filter((id): id is string => !!id)) : undefined;
  return {
    platform: 'lark',
    sessionId: input.sessionId,
    chatId: input.chatId,
    scope: target.mode === 'thread' ? 'thread' : 'chat',
    ...(target.mode === 'thread' ? { rootMessageId: target.rootMessageId } : {}),
    ...(target.mode === 'quote' ? { replyToMessageId: target.rootMessageId } : {}),
    text: parts ? signedPersonalText({ ...parts, body: personalFlatMarkdown(parts.body, 'text') })
      : appendOwnerSendSignature(input.text, signature),
    ...(input.attachments?.length ? { attachments: input.attachments } : {}),
    editorType: 'simple',
    clientRequestId: input.clientRequestId,
  };
}

/** Size the exact text-only request before selecting file fallback. This shares
 * the signature and envelope with the actual send, including quote/thread roots. */
export function substituteOwnerTextRequestBytes(input: SubstituteOwnerFinalInput): number {
  const { attachments: _attachments, ...textOnly } = input;
  return Buffer.byteLength(JSON.stringify(ownerSendPayload(textOnly)));
}

export function substituteOwnerTextRequestExceedsLimit(input: SubstituteOwnerFinalInput): boolean {
  return substituteOwnerTextRequestBytes(input) > PLUGIN_IM_USER_BRIDGE_REQUEST_MAX_BYTES;
}

function liveNativeOwnerSendBotConfig(bot: SubstituteOwnerFinalInput['bot']): { nativeOwnerSendEnabled?: boolean } {
  if (bot.nativeOwnerSendEnabled === false) return bot;
  try {
    return getBot(bot.larkAppId).config;
  } catch {
    return bot;
  }
}

/** Automatic final-answer transport for substitute mode. Plugin selection is
 * entirely capability based; no bridge plugin id is baked into Botmux. */
function assertOwnerSendEnabled(
  input: SubstituteOwnerFinalInput,
  global: Pick<GlobalConfig, 'plugins' | 'personalSubstitute'>,
  options?: { allowPausedDeliveredAdoption?: boolean },
): void {
  const personal = applyGuestToolPolicyToPersonalSubstitute(global.personalSubstitute, input.bot);
  if (input.phase === 'reminder') {
    const sender = input.ownerPolicy?.personalBridge?.source?.senderOpenId;
    const reminderSec = personal?.progressReminderSec ?? DEFAULT_PROGRESS_REMINDER_SEC;
    if (!reminderEligible(input.ownerPolicy) || !validProgressReminderSec(reminderSec) || reminderSec === 0
        || input.attachments?.length || !sender || personal?.ignoredSenderOpenIds?.includes(sender)) {
      throw new SubstituteOwnerSendError('reminder_not_enabled');
    }
  }
  if (input.ownerPolicy?.personalBridge?.source?.ownerSelfChat
      && (!input.ownerPolicy.personal || (input.ownerPolicy.transport !== 'platform'
        && !(input.ownerPolicy.transport === 'private-bot' && input.ownerPolicy.personalBridge.source.nativeP2p)))) {
    throw new SubstituteOwnerSendError('transport_changed');
  }
  if (input.ownerPolicy?.personal === true) {
    if (personal?.enabled !== true || !personal.targetBotAppId
        || personal.targetBotAppId !== input.bot.larkAppId) {
      throw new SubstituteOwnerSendError('not_enabled');
    }
    // The per-chat /substitute switch is a personal-mode gate for both
    // transports. This assertion runs initially, before grant and before send.
    if (!isSubstituteEnabledForChat(input.bot.larkAppId, input.chatId)) {
      throw new SubstituteOwnerSendError('not_enabled');
    }
    const bridge = input.ownerPolicy.personalBridge;
    const source = bridge?.source;
    const nativeP2p = input.ownerPolicy.transport === 'private-bot' || source?.nativeP2p === true;
    const nativeGroup = source?.nativeGroup === true;
    const nativeDirect = nativeP2p || nativeGroup;
    if (nativeDirect) {
      if (input.ownerPolicy.transport === 'private-bot'
          && !evaluateNativeOwnerSendGate(liveNativeOwnerSendBotConfig(input.bot), 'personal_substitute_private_bot').allowed) {
        throw new SubstituteOwnerSendError('native_owner_send_disabled');
      }
      const targets = personal.targets ?? input.bot.substituteMode?.targets ?? [];
      const owner = personalSubstituteNativeP2pOwner({ targets });
      const chatIds = new Set([input.chatId, bridge?.providerChatId,
        bridge?.openChatId].filter((id): id is string => !!id));
      const matches = (configured: readonly string[] | undefined) =>
        configured?.some(chatId => chatIds.has(chatId)) === true;
      if ((nativeP2p && !personalSubstituteNativeP2pActive(personal))
          || (nativeGroup && (!personalSubstituteNativeGroupActive(personal) || source?.chatType !== 'group'))
          || (input.ownerPolicy.transport === 'platform' && personalSubstituteTransport(personal) !== 'platform')
          || !owner?.openId || owner.openId !== input.ownerPolicy.personalOwner?.openId
          || matches(personal.excludedChats)
          || (personal.chatScope === 'allowlist' && !matches(personal.chats))) {
        throw new SubstituteOwnerSendError('not_enabled');
      }
      if (source?.nativeP2p) {
        const isColleagueOwnerDm = !source.ownerSelfChat && source.senderOpenId === owner.openId;
        if (nativeGroup || source.chatType !== 'p2p'
            || input.ownerPolicy.transport !== personalSubstituteNativeP2pOwnerTransport(personal)
            || (!options?.allowPausedDeliveredAdoption && isPersonalSubstituteChatPaused(input.bot.larkAppId, input.chatId))) {
          throw new SubstituteOwnerSendError('not_enabled');
        }
        if (isColleagueOwnerDm) {
          const allowOwnerInColleagueChat = source.prefixedRequest === true
            && source.internal === true
            && source.chatMode === 'direct';
          if (!allowOwnerInColleagueChat || !source.p2pPeer || !source.replyTarget || chatIds.size !== 1
              || boundOwner(targets) !== owner.openId
              || !hasFixedSelfChatSignature(personal)
              || !hasFixedSelfChatSignature({ ownerSendSignature: input.ownerPolicy.ownerSendSignature })
              || !matchesPersonalPeer(source.p2pPeer, input.chatId, source.senderOpenId, owner.openId, false, {
                external: false,
                allowOwnerInColleagueChat: true,
              })) {
            throw new SubstituteOwnerSendError('not_enabled');
          }
        } else if (source.p2pPeer) {
          const audience = personalBridgeAudience(source, personal.allowExternal === true);
          if (!audience || chatIds.size !== 1 || boundOwner(targets) !== owner.openId
              || !matchesPersonalPeer(source.p2pPeer, input.chatId, source.senderOpenId, owner.openId, !!source.ownerSelfChat, {
                external: audience === 'external',
                allowExternal: personal.allowExternal === true,
              })) {
            throw new SubstituteOwnerSendError('not_enabled');
          }
        }
      }
    } else if (personalSubstituteTransport(personal) !== (input.ownerPolicy.transport ?? 'plugin')) {
      throw new SubstituteOwnerSendError('transport_changed');
    }
    // A grant can outlive a scene, ingress or chat policy edit.
    const chatIds = [...new Set([input.chatId, bridge?.providerChatId, bridge?.openChatId]
      .filter((id): id is string => !!id))];
    if ((input.ownerPolicy.transport === 'platform' || bridge)
        && (personalSubstituteScopeRejection(personal, source?.chatType ?? 'group', input.chatId, chatIds)
          || (source?.chatType === 'group' && usesAllInternalGroups(personal) && source.internal !== true))) {
      throw new SubstituteOwnerSendError('not_enabled');
    }
    // External native groups are read-only and require the live allowExternal
    // grant on every send/grant boundary; a revoked policy must stop final POST.
    if (nativeGroup && source?.external === true && personal.allowExternal !== true) {
      throw new SubstituteOwnerSendError('external_disabled');
    }
    if (bridge && source?.replyTarget && (input.ownerPolicy.transport === 'platform' || source.nativeP2p)) {
      const planned = source.chatMode && planPersonalReplyForAdmission(personal, {
        ...source, chatId: input.chatId, chatMode: source.chatMode,
      }, { ...(source.nativeP2p === true ? { nativeP2p: true as const } : {}) });
      if (!planned || source.chatId !== input.chatId || input.chatId !== (bridge.openChatId ?? bridge.providerChatId)
          || !samePersonalTarget(planned.target, source.replyTarget) || !samePersonalTarget(source.replyTarget, input.target)) {
        throw new SubstituteOwnerSendError('reply_target_mismatch');
      }
    }
    if (input.ownerPolicy.transport === 'platform') {
      if (!evaluateNativeOwnerSendGate(liveNativeOwnerSendBotConfig(input.bot), 'personal_substitute_platform').allowed) {
        throw new SubstituteOwnerSendError('native_owner_send_disabled');
      }
      const targets = personal.targets ?? input.bot.substituteMode?.targets ?? [];
      if (input.ownerPolicy.ownerBang) {
        const id = input.ownerPolicy.personalOwner?.openId;
        if (bridge || !id || boundOwner(targets) !== id || personal.ignoredSenderOpenIds?.includes(id)
            || targets[0]?.unionId !== input.ownerPolicy.personalOwner?.unionId
            || !ownerBangChatAllowed(personal, input.chatId)) throw new SubstituteOwnerSendError('not_enabled');
      }
      if (!nativeDirect) {
        const route = personalSubstituteInboundRoute(personal, source?.chatType ?? 'group');
        if (source ? route !== 'plugin' : route !== 'bot-ws') {
          throw new SubstituteOwnerSendError('inbound_changed');
        }
      }
      if (source) {
        const owner = input.ownerPolicy.personalOwner;
        if (!owner?.unionId || !targets.some(t => !t.appId && t.unionId === owner.unionId
            && (!owner.openId || t.openId === owner.openId))) {
          throw new SubstituteOwnerSendError('owner_identity_unavailable');
        }
        if (source.unprefixedRequest && (nativeDirect || source.prefixedRequest || !source.internal || !source.replyTarget
            || !source.reactionPluginId || !source.senderOpenId || boundOwner(targets) !== owner.openId
            || personal.allowExternal || requiresPersonalSubstitutePrefix(personal, source.chatType)
            || (source.ownerSelfChat ? source.senderOpenId !== owner.openId || !hasFixedSelfChatSignature(personal)
              || input.ownerPolicy.ownerSendSignature !== (personal.ownerSendSignature ?? DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE)
              : source.senderOpenId === owner.openId || (source.chatType === 'p2p' && !source.p2pPeer)))) {
          throw new SubstituteOwnerSendError('inbound_changed');
        }
        if (!nativeDirect && (source.p2pPeer
            || (source.chatType === 'p2p' && personal.enableDm !== false && !source.ownerSelfChat))) {
          const audience = personalBridgeAudience(source, personal.allowExternal === true);
          if (source.chatType !== 'p2p' || !audience || bridge.providerChatId !== input.chatId
              || (bridge.openChatId && bridge.openChatId !== input.chatId)
              || boundOwner(targets) !== owner.openId
              || !matchesPersonalPeer(source.p2pPeer, input.chatId, source.senderOpenId, owner.openId, !!source.ownerSelfChat, {
                external: audience === 'external', allowExternal: personal.allowExternal === true,
              })) {
            throw new SubstituteOwnerSendError('not_enabled');
          }
        }
        if (source.ownerSelfChat) {
          if (!owner.openId || boundOwner(targets) !== owner.openId) throw new SubstituteOwnerSendError('owner_identity_unavailable');
          if (source.chatType !== 'p2p' || (!source.replyTarget && input.target.mode !== (personal.dmReplyMode ?? 'plain'))
              || (input.target.mode === 'plain' && input.target.chatId !== input.chatId)
              || bridge.providerChatId !== input.chatId || (bridge.openChatId && bridge.openChatId !== input.chatId)) {
            throw new SubstituteOwnerSendError('reply_target_mismatch');
          }
        }
      }
      if (source?.chatType === 'p2p' ? personal.enableDm === false : personal.enableGroup === false) {
        throw new SubstituteOwnerSendError('not_enabled');
      }
      for (const chatId of chatIds) {
        if (!isSubstituteEnabledForChat(input.bot.larkAppId, chatId)
            || (!options?.allowPausedDeliveredAdoption && (source || input.ownerPolicy.ownerBang)
              && isPersonalSubstituteChatPaused(input.bot.larkAppId, chatId))) {
          throw new SubstituteOwnerSendError('not_enabled');
        }
      }
    }
  } else {
    if (personal?.enabled && personal.transport === 'platform' && personal.inboundTransport !== undefined) {
      throw new SubstituteOwnerSendError('turn_policy_unavailable');
    }
    if (input.bot.substituteMode?.replyAsOwner !== true) throw new SubstituteOwnerSendError('not_enabled');
    if (personal?.enabled === true && personal.targetBotAppId
        && input.bot.larkAppId !== personal.targetBotAppId) {
      throw new SubstituteOwnerSendError('not_enabled');
    }
  }
}

export function personalOwnerDeliveryRequestId(
  appId: string, ownerUnionId: string, chatId: string, sourceMessageId: string, phase: PersonalDeliveryPhase,
): string {
  return createHash('sha256').update(JSON.stringify([appId, ownerUnionId, chatId, sourceMessageId, phase])).digest('hex');
}

export interface SubstituteOwnerFinalReceipt {
  messageId: string;
  pluginId?: string;
  /** Native platform alias retained for post-commit settlement recovery. */
  openMessageId?: string;
  /** Provider topic evidence; absence is repaired by the bounded root lookup. */
  threadId?: string;
  /** Frozen at the original turn. A saved effect never adopts a newer global epoch. */
  nativeP2pEpoch?: number;
  /** Frozen native-group polling generation for this turn. */
  nativeGroupEpoch?: number;
}

function nativeThreadReceiptFields(
  input: SubstituteOwnerFinalInput,
  openMessageId: string | undefined,
  threadId: string | undefined,
  allowCurrentEpoch: boolean,
): Omit<SubstituteOwnerFinalReceipt, 'messageId' | 'pluginId'> {
  const source = input.ownerPolicy?.personalBridge?.source;
  if ((!source?.nativeP2p && !source?.nativeGroup) || input.target.mode !== 'thread') return {};
  const nativeP2pEpoch = source.nativeP2p
    ? (source.nativeP2pEpoch !== undefined
      ? source.nativeP2pEpoch
      : allowCurrentEpoch ? input.global.personalSubstitute?.nativeP2pEpoch ?? 0 : undefined)
    : undefined;
  const nativeGroupEpoch = source.nativeGroup
    ? (source.nativeGroupEpoch !== undefined
      ? source.nativeGroupEpoch
      : allowCurrentEpoch ? input.global.personalSubstitute?.nativeGroupEpoch ?? 0 : undefined)
    : undefined;
  return {
    ...(openMessageId ? { openMessageId } : {}),
    ...(source.threadId ?? threadId ? { threadId: source.threadId ?? threadId } : {}),
    ...(nativeP2pEpoch !== undefined ? { nativeP2pEpoch } : {}),
    ...(nativeGroupEpoch !== undefined ? { nativeGroupEpoch } : {}),
  };
}

// The outbox can commit before either local write. Repeat both on recovery
// without repeating the POST, even if the topic id still needs a root lookup.
function writeNativeThreadReceipt(
  input: SubstituteOwnerFinalInput,
  receipt: SubstituteOwnerFinalReceipt,
  onError: (stage: 'settlement' | 'registration', error: unknown) => void,
): string | undefined {
  const source = input.ownerPolicy?.personalBridge?.source;
  const ownerId = input.ownerPolicy?.personalOwner?.openId;
  if ((!source?.nativeP2p && !source?.nativeGroup) || input.target.mode !== 'thread' || !ownerId) return undefined;
  const resolvedThreadId = source.threadId ?? receipt.threadId;
  const syncedNativeGroupThreadId = source.nativeGroup && isNativeTopicId(resolvedThreadId)
    ? resolvedThreadId : undefined;
  for (const id of new Set([receipt.messageId, receipt.openMessageId])) {
    if (!id) continue;
    try { recordNativeP2pSettlement(input.bot.larkAppId, input.chatId, id, config.session.dataDir); }
    catch (error) { onError('settlement', error); }
  }
  const channel: 'p2p' | 'group' = source.nativeGroup ? 'group' : 'p2p';
  const epoch = channel === 'group' ? receipt.nativeGroupEpoch : receipt.nativeP2pEpoch;
  if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 0) {
    // Legacy receipts without a frozen epoch may settle their ids, but must not
    // re-enter a new polling generation. The chat-list discovery fallback remains.
    logger.warn('[personal-substitute] native thread receipt lacks a frozen epoch');
    return syncedNativeGroupThreadId;
  }
  try {
    const now = Date.now();
    const registered = new PersonalSubstituteNativeP2pStore(config.session.dataDir, channel).trackThread(
      input.bot.larkAppId, ownerId, epoch,
      {
        chatId: input.chatId,
        rootMessageId: input.target.rootMessageId,
        threadId: resolvedThreadId,
        lastActivityMs: now,
      },
      now,
    );
    // A false result is an epoch/capacity/binding decision, not a transient I/O
    // failure. Never rebind an old reply into a newer polling epoch.
    if (!registered) logger.warn('[personal-substitute] native thread receipt was not registered');
  } catch (error) { onError('registration', error); }
  return syncedNativeGroupThreadId;
}

function recordNativeThreadReceipt(
  input: SubstituteOwnerFinalInput,
  receipt: SubstituteOwnerFinalReceipt,
): void {
  writeNativeThreadReceipt(input, receipt, (stage, _error) => {
    logger.warn(stage === 'settlement'
      ? '[personal-substitute] failed to persist native thread echo settlement'
      : '[personal-substitute] failed to register native thread receipt');
  });
}

/** Run only after the provider receipt is durable. Callers invoke this after
 * sendSubstituteOwnerFinal: a delivered output effect replays this local write
 * without dispatching another POST, and returns any verified native-group
 * `omt_*` topic id so the caller can sync `ds.session.larkThreadId`. Raw local
 * errors deliberately retain that recovery path. */
export function reconcileNativeThreadReceipt(
  input: SubstituteOwnerFinalInput,
  receipt: SubstituteOwnerFinalReceipt,
): string | undefined {
  return writeNativeThreadReceipt(input, receipt, (_stage, error) => { throw error; });
}

export async function sendSubstituteOwnerFinal(input: SubstituteOwnerFinalInput): Promise<SubstituteOwnerFinalReceipt> {
  const source = input.ownerPolicy?.personalBridge?.source;
  const phase = input.phase ?? 'final';
  if (phase !== 'reminder' && source) personalSubstituteReminders.end(input.bot.larkAppId, input.chatId, source.messageId);
  // outputControl.effect is already the sole receipt authority for guarded worker
  // outputs. Writing a second personal receipt here would leave two commit points
  // whose recovery cannot be joined atomically. Guest/reminder sends without
  // effectHooks keep using the independent personal outbox.
  const journaledSource = input.ownerPolicy?.personal && source && (input.ownerPolicy.transport === 'platform'
    || (input.ownerPolicy.transport === 'private-bot' && source.nativeP2p && !input.effectHooks));
  const journal = journaledSource && !input.effectHooks
    ? outputDeliveryJournal(config.session.dataDir, input.bot.larkAppId) : undefined;
  const target = JSON.stringify(input.target.mode === 'plain'
    ? ['plain', input.target.chatId] : [input.target.mode, input.target.rootMessageId]);
  const uncertain = (reason: string) => {
    const failure = new SubstituteOwnerSendError(reason);
    failure.uncertain = true;
    logger.error(`[personal-substitute] phase=${phase} delivery=uncertain code=${reason}`);
    return failure;
  };
  let substantiveIds: [string, string] | undefined;
  if (source && journaledSource) {
    // The worker's publication UUID and a guest task ID are replaceable.
    // The authenticated source + phase identify a single provider effect. Keep
    // this identity even when output_effects is authoritative: legacy versions
    // wrote both journals, so recovery must reproduce their exact provider UUID.
    const phaseId = (kind: PersonalDeliveryPhase) => personalOwnerDeliveryRequestId(input.bot.larkAppId,
      input.ownerPolicy?.personalOwner?.unionId ?? '', input.chatId, source.messageId, kind);
    const requestId = phaseId(phase);
    if (journal && phase === 'reminder') {
      assertOwnerSendEnabled(input, input.global);
      substantiveIds = [phaseId('draft'), phaseId('final')];
      if (substantiveIds.some(id => journal.personalDelivery(id))) throw new SubstituteOwnerSendError('answer_started');
    }
    input = { ...input, clientRequestId: requestId };
    const prior = journal?.personalDelivery(requestId);
    if (prior) {
      if (phase === 'reminder') throw new SubstituteOwnerSendError('reminder_already_claimed');
      if (prior.state === 'attempting') journal?.uncertainPersonalDelivery(requestId, 'interrupted_post');
      if (prior.state !== 'delivered' || !prior.messageId) throw uncertain(prior.reason || 'interrupted_post');
      if (prior.target !== target) throw new SubstituteOwnerSendError('reply_target_mismatch');
      // Already committed to Feishu: keep structural policy checks (e.g.
      // inbound_changed, target match) while allowing a post-POST chat pause
      // to adopt the committed receipt and complete local thread reconciliation.
      input.assertCurrent?.({ allowPausedDeliveredAdoption: true });
      assertOwnerSendEnabled(input, input.readLiveGlobal?.() ?? input.global, { allowPausedDeliveredAdoption: true });
      const receipt: SubstituteOwnerFinalReceipt = {
        messageId: prior.messageId,
        ...nativeThreadReceiptFields(input, prior.openMessageId, prior.threadId ?? undefined, false),
      };
      recordNativeThreadReceipt(input, receipt);
      return receipt;
    }
  }
  assertOwnerSendEnabled(input, input.global);
  let attempted = false;
  const ambiguous = (code: string) => {
    try { journal?.uncertainPersonalDelivery(input.clientRequestId, code); }
    catch { logger.error('[personal-substitute] could not settle uncertain delivery'); }
    return uncertain(code);
  };
  let nonDeliveryReported = false;
  const reportNotDelivered = (): void => {
    if (nonDeliveryReported) return;
    nonDeliveryReported = true;
    input.effectHooks?.providerRequestNotDelivered();
  };
  const assertDeliveryCurrent = (): void => {
    input.assertCurrent?.();
    if (journal && (journal.personalDelivery(input.clientRequestId) || substantiveIds?.some(id => journal.personalDelivery(id)))) {
      throw new SubstituteOwnerSendError('concurrent_delivery');
    }
    assertOwnerSendEnabled(input, input.readLiveGlobal?.() ?? input.global);
  };
  const beforeSend = (identity?: OutputProviderRequestIdentity): void => {
    try {
      assertDeliveryCurrent();
      input.effectHooks?.beforeProviderEffect();
    } catch (error) {
      // Definite pre-send rejection: no provider request has been constructed.
      reportNotDelivered();
      if (error instanceof SubstituteOwnerSendError) throw error;
      throw new SubstituteOwnerSendError('session_not_current');
    }
    // From this point every upstream HTTP status is ambiguous: the provider may
    // have accepted the owner message even when it answers 401/409/429/503.
    if (journal) {
      if (!journal.beginPersonalDelivery(input.clientRequestId, input.chatId, phase, target, substantiveIds)) {
        throw new SubstituteOwnerSendError('concurrent_delivery');
      }
      attempted = true;
    }
    // Direct Lark user-token senders supply a retry identity. Plugin bridges
    // call this hook without one and keep the journal's strict uncertainty fence.
    input.effectHooks?.providerRequestStarted(identity);
  };

  let delivered: { messageId: string; pluginId?: string };
  let openMessageId: string | undefined;
  let threadId: string | undefined;
  let receiptFailed = false;
  let aliasesRecorded = false;
  if (input.ownerPolicy?.personal === true && input.ownerPolicy.transport === 'private-bot') {
    const openId = input.ownerPolicy.personalOwner?.openId;
    if (!openId) {
      reportNotDelivered();
      throw new SubstituteOwnerSendError('owner_identity_unavailable');
    }
    if (input.attachments?.length) {
      reportNotDelivered();
      throw new SubstituteOwnerSendError('attachments_unsupported');
    }
    let outcome: Awaited<ReturnType<typeof sendOwnerTextViaPrivateBot>>;
    try {
      outcome = await sendOwnerTextViaPrivateBot({
        bot: input.bot,
        openId,
        target: {
          chatId: input.chatId,
          ...(input.target.mode !== 'plain' ? {
            replyToMessageId: input.target.rootMessageId,
            replyInThread: input.target.mode === 'thread',
          } : {}),
        },
        text: input.text,
        ownerSendSignature: substituteOwnerSendSignature(input),
        clientRequestId: input.clientRequestId,
        echo: {
          chatIds: [...new Set([input.chatId, input.ownerPolicy.personalBridge?.providerChatId,
            input.ownerPolicy.personalBridge?.openChatId].filter((id): id is string => !!id))],
          owner: input.ownerPolicy.personalOwner,
        },
        beforeSend,
        beforeEcho: assertDeliveryCurrent,
        ...(input.signal ? { signal: input.signal } : {}),
      }, input.privateBot);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('output_effect_')) throw error;
      if (attempted) throw ambiguous('private_bot_send_failed');
      reportNotDelivered();
      throw error instanceof SubstituteOwnerSendError
        ? error
        : new SubstituteOwnerSendError('private_bot_send_failed');
    }
    if (!outcome.ok) {
      if (outcome.providerAttempted && (source?.nativeP2p || journal)) throw ambiguous(outcome.code);
      if (!outcome.providerAttempted && journal && attempted) {
        if (!journal.cancelPersonalDelivery(input.clientRequestId)) throw ambiguous(outcome.code);
        attempted = false;
      }
      if (!outcome.providerAttempted) reportNotDelivered();
      logger.error(`[substitute] private Bot owner send failed code=${outcome.code} chat=${input.chatId} session=${input.sessionId}`);
      throw new SubstituteOwnerSendError(outcome.code);
    }
    threadId = outcome.threadId;
    delivered = { messageId: outcome.messageId };
    logger.info(`[substitute] private Bot owner send succeeded chat=${input.chatId} session=${input.sessionId} message=${outcome.messageId}`);
  } else if (input.ownerPolicy?.personal === true && (input.ownerPolicy.transport ?? 'plugin') === 'platform') {
    let outcome: Awaited<ReturnType<typeof sendSubstituteOwnerPlatform>>;
    try {
      outcome = await sendSubstituteOwnerPlatform({
        bot: input.bot,
        phase,
        ownerPolicy: input.ownerPolicy,
        sessionId: input.sessionId,
        chatId: input.chatId,
        target: input.target,
        text: input.text,
        ownerSendSignature: substituteOwnerSendSignature(input),
        ...(input.attachments?.length ? { attachments: input.attachments } : {}),
        clientRequestId: input.clientRequestId,
        ...(input.signal ? { signal: input.signal } : {}),
        beforeGrant: () => {
          try { assertDeliveryCurrent(); }
          catch (error) {
            if (error instanceof SubstituteOwnerSendError) throw error;
            throw new SubstituteOwnerSendError('session_not_current');
          }
        },
        beforeSend,
      }, input.platform);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('output_effect_')) throw error;
      if (attempted) throw ambiguous(errorCodeForPlatformFailure(error));
      reportNotDelivered();
      throw error instanceof SubstituteOwnerSendError
        ? error
        : new SubstituteOwnerSendError(errorCodeForPlatformFailure(error));
    }
    if (!outcome.ok) {
      if (outcome.providerAttempted) throw ambiguous(outcome.code);
      if (journal && attempted) {
        // A final pre-POST deadline/cancellation fence is definite evidence that
        // no provider effect started. Roll back both journals only while the
        // personal row is still attempting; an observer's uncertain row wins.
        if (!journal.cancelPersonalDelivery(input.clientRequestId)) throw ambiguous(outcome.code);
        attempted = false;
      }
      reportNotDelivered();
      logger.error(`[substitute] platform owner send failed code=${outcome.code} chat=${input.chatId} session=${input.sessionId}`);
      throw new SubstituteOwnerSendError(outcome.code);
    }
    threadId = outcome.threadId;
    delivered = { messageId: outcome.messageId };
    openMessageId = outcome.openMessageId;
    aliasesRecorded = outcome.ownerAliasesRecorded === true;
    logger.info(`[substitute] platform owner send succeeded chat=${input.chatId} session=${input.sessionId} message=${outcome.messageId}`);
  } else {
    const gateway = input.gateway ?? createImUserBridgeGateway();
    const outcome = await gateway.send('lark', ownerSendPayload(input), {
      enabledPluginIds: resolveEffectivePluginIds(input.bot, input.global),
      ...(input.signal ? { signal: input.signal } : {}),
      // Keep the bridge cancellation signal out of the provider identity slot.
      beforeSend: () => beforeSend(),
    });
    if (!outcome.ok) {
      if (outcome.providerAttempted !== true) reportNotDelivered();
      logger.error(`[substitute] owner send failed code=${outcome.code} plugin=${outcome.pluginId ?? '-'} chat=${input.chatId} session=${input.sessionId}`);
      throw new SubstituteOwnerSendError(outcome.code, outcome.pluginId);
    }
    delivered = { messageId: outcome.result.messageId, pluginId: outcome.pluginId };
    openMessageId = outcome.result.openMessageId;
    logger.info(`[substitute] owner send succeeded plugin=${outcome.pluginId} chat=${input.chatId} session=${input.sessionId} message=${outcome.result.messageId}`);
  }
  if (journal) {
    try { journal.confirmPersonalDelivery(input.clientRequestId, delivered.messageId, openMessageId, threadId); }
    catch { receiptFailed = true; } // Still fence the returned aliases below.
  }
  // A legacy plugin reply can echo after a switch to personal mode. Record
  // every accepted owner receipt, but only settle the originating personal outbox.
  if (!aliasesRecorded) {
    try {
      const bridge = input.ownerPolicy?.personalBridge;
      const chatIds = [input.chatId, bridge?.providerChatId, bridge?.openChatId].filter((id): id is string => !!id);
      const messageIds = openMessageId ? [delivered.messageId, openMessageId] : [delivered.messageId];
      notePersonalSubstituteOwnerMessageAliases(input.bot.larkAppId, chatIds, messageIds, Date.now(),
        input.ownerPolicy?.personal ? input.clientRequestId : undefined);
    } catch (error) {
      // The provider has already accepted the message. Never retry on bookkeeping failure.
      logger.warn(`[personal-substitute] failed to persist echo evidence chat=${input.chatId} message=${delivered.messageId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const receipt: SubstituteOwnerFinalReceipt = {
    ...delivered,
    ...nativeThreadReceiptFields(input, openMessageId, threadId, true),
  };
  recordNativeThreadReceipt(input, receipt);
  if (receiptFailed) throw ambiguous('receipt_persist_failed');
  return receipt;
}

export const personalSubstituteReminders = new PersonalSubstituteReminders(sendSubstituteOwnerFinal);

function errorCodeForPlatformFailure(error: unknown): string {
  // Dependency implementations are injectable, but no raw exception message is
  // promoted to a public code: it could contain a URL or credential.
  return error instanceof Error && /aborted|中止/iu.test(error.message) ? 'request_aborted' : 'platform_send_failed';
}
