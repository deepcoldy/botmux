import { createHash } from 'node:crypto';
import { PersonalSubstituteNativeP2pStore } from '../services/personal-substitute-native-p2p-store.js';
import { recordNativeP2pSettlement } from '../services/session-store.js';
import { config } from '../config.js';
import { sanitizePersonalAnswer, signedPersonalText } from './personal-substitute-sanitize.js';
import { personalFlatMarkdown } from './personal-substitute-card.js';
import { outputDeliveryJournal, type PersonalDeliveryPhase } from '../services/output-delivery-journal.js';
import { matchesPersonalOwnerColleaguePeer, matchesPersonalPeer, personalBridgeAudience, planPersonalReplyForAdmission, samePersonalTarget } from './personal-substitute-reply-plan.js';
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
import type { OutputProviderEffectHooks, OutputProviderPayload, OutputProviderRequestIdentity } from '../services/output-delivery-journal.js';
import { PLUGIN_IM_USER_BRIDGE_REQUEST_MAX_BYTES, type ImUserBridgeAttachment, type ImUserBridgeSendRequest } from './plugins/im-user-bridge/protocol.js';
import {
  DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE,
  boundOwner,
  hasFixedSelfChatSignature,
  requiresPersonalSubstitutePrefix,
  personalSubstituteNativeP2pActive,
  personalSubstituteNativeP2pOwnerTransport,
  personalSubstituteNativeGroupActive,
  ownerBangChatAllowed,
  personalSubstituteTransport,
  personalSubstituteUniqueOwnerTarget,
} from './personal-substitute-config.js';
import {
  commitPersonalSubstituteOwnerOutbound,
  notePersonalSubstituteOwnerMessageAliases,
  notePersonalSubstituteOwnerOutbound,
  rollbackPersonalSubstituteOwnerOutbound,
} from '../services/personal-substitute-state-store.js';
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
import { evaluateNativeOwnerSendGate } from './native-owner-send-policy.js';
import { applyGuestToolPolicyToPersonalSubstitute } from './guest-tool-policy.js';
import { resendableOwnerSendFailure } from './substitute-owner-send-policy.js';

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
  /** Where the output journal keeps the first request's body. Feishu collapses a
   * repeat only when it is identical, and signature fields, the Bot name or the
   * chat roster may change between two attempts. */
  firstRequest?: { read(): OutputProviderPayload | undefined; save(payload: OutputProviderPayload): void };
  /** Production passes a fresh global reader so the provider-effect fence also
   * rejects a target switch that happened while the gateway was waiting. */
  readLiveGlobal?: () => Pick<GlobalConfig, 'plugins' | 'personalSubstitute'>;
  assertCurrent?: () => void;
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
  options: { receiptRecovery?: boolean } = {},
): void {
  const personal = applyGuestToolPolicyToPersonalSubstitute(global.personalSubstitute, input.bot);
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
    const chatIds = [...new Set([input.chatId, bridge?.providerChatId, bridge?.openChatId]
      .filter((id): id is string => !!id))];
    if (nativeDirect) {
      if (input.ownerPolicy.transport === 'private-bot'
          && !evaluateNativeOwnerSendGate(liveNativeOwnerSendBotConfig(input.bot), 'personal_substitute_private_bot').allowed) {
        throw new SubstituteOwnerSendError('native_owner_send_disabled');
      }
      const targets = personal.targets ?? input.bot.substituteMode?.targets ?? [];
      const owner = personalSubstituteNativeP2pOwner({ targets });
      if ((nativeP2p && !personalSubstituteNativeP2pActive(personal))
          || (nativeGroup && (!personalSubstituteNativeGroupActive(personal) || source?.chatType !== 'group'))
          || (input.ownerPolicy.transport === 'platform' && personalSubstituteTransport(personal) !== 'platform')
          || !owner?.openId || owner.openId !== input.ownerPolicy.personalOwner?.openId) {
        throw new SubstituteOwnerSendError('not_enabled');
      }
      if (source?.nativeP2p && (nativeGroup || source.chatType !== 'p2p' || !source.internal
          || input.ownerPolicy.transport !== personalSubstituteNativeP2pOwnerTransport(personal)
          || !source.replyTarget || chatIds.length !== 1 || boundOwner(targets) !== owner.openId
          || !(matchesPersonalPeer(source.p2pPeer, input.chatId, source.senderOpenId, owner.openId, !!source.ownerSelfChat)
            || matchesPersonalOwnerColleaguePeer(source.p2pPeer, input.chatId, source.senderOpenId, owner.openId)))) {
        throw new SubstituteOwnerSendError('not_enabled');
      }
    } else if (personalSubstituteTransport(personal) !== (input.ownerPolicy.transport ?? 'plugin')) {
      throw new SubstituteOwnerSendError('transport_changed');
    }
    // A grant can outlive a scene or ingress policy edit.
    if ((input.ownerPolicy.transport === 'platform' || bridge)
        && source?.chatType === 'group' && usesAllInternalGroups(personal) && source.internal !== true) {
      throw new SubstituteOwnerSendError('not_enabled');
    }
    if (bridge && source?.replyTarget && (input.ownerPolicy.transport === 'platform' || source.nativeP2p)) {
      // replyMode/dmReplyMode choose the form of the next question. This turn
      // froze its own at admission, so re-plan with that form: only the position
      // is re-proven here, and an edit made while the CLI ran cannot drop a
      // finished answer.
      const mode = source.replyTarget.mode;
      const frozenForm = { ...personal, dmReplyMode: mode, ...(mode === 'plain' ? {} : { replyMode: mode }) };
      const planned = source.chatMode && planPersonalReplyForAdmission(frozenForm, {
        ...source, chatId: input.chatId, chatMode: source.chatMode,
      }, {
        nativeP2p: source.nativeP2p,
        ...(source.nativeGroup === true ? { nativeGroup: true as const } : {}),
      });
      if (!planned || source.chatId !== input.chatId || input.chatId !== (bridge.openChatId ?? bridge.providerChatId)
          || !samePersonalTarget(planned.target, source.replyTarget) || !samePersonalTarget(source.replyTarget, input.target)) {
        throw new SubstituteOwnerSendError('reply_target_mismatch');
      }
    }
    const bridgeGroup = !!bridge && source?.chatType === 'group';
    // External bridge groups are read-only and require the live allowExternal
    // grant on every send/grant boundary; a revoked policy must stop final POST.
    if (bridgeGroup && source?.external === true && personal.allowExternal !== true) {
      throw new SubstituteOwnerSendError('external_disabled');
    }
    const externalBridgePrefixAllowed = bridgeGroup && source?.externalPrefixedRequest === true
      && source.external === true && personal.allowExternal === true;
    // Replayed or stale bridge-group turns must not escape at the last provider
    // boundary. Only ingress-frozen explicit-prefix proof authorizes the send;
    // external groups additionally need the live external-chat grant above.
    // A persisted journal row predating this field must reach its recovery or
    // uncertainty settlement. Those branches never issue a new grant or POST;
    // every new delivery still needs frozen explicit-prefix proof.
    if (!options.receiptRecovery && bridgeGroup
        && source?.prefixedRequest !== true && !externalBridgePrefixAllowed) {
      throw new SubstituteOwnerSendError('inbound_changed');
    }
    if (input.ownerPolicy.transport === 'platform') {
      if (!evaluateNativeOwnerSendGate(liveNativeOwnerSendBotConfig(input.bot), 'personal_substitute_platform').allowed) {
        throw new SubstituteOwnerSendError('native_owner_send_disabled');
      }
      const targets = personal.targets ?? input.bot.substituteMode?.targets ?? [];
      const canonicalOwner = personalSubstituteUniqueOwnerTarget(targets);
      if (input.ownerPolicy.ownerBang) {
        const id = input.ownerPolicy.personalOwner?.openId;
        if (bridge || !id || boundOwner(targets) !== id || personal.ignoredSenderOpenIds?.includes(id)
            || canonicalOwner?.unionId !== input.ownerPolicy.personalOwner?.unionId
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
        if (!isSubstituteEnabledForChat(input.bot.larkAppId, chatId)) {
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
}

function nativeThreadReceiptFields(
  input: SubstituteOwnerFinalInput, openMessageId: string | undefined, threadId: string | undefined,
  allowCurrentEpoch: boolean,
) {
  const source = input.ownerPolicy?.personalBridge?.source;
  if (!source?.nativeP2p || input.target.mode !== 'thread') return {};
  const epoch = source.nativeP2pEpoch !== undefined
    ? source.nativeP2pEpoch
    : allowCurrentEpoch ? input.global.personalSubstitute?.nativeP2pEpoch ?? 0 : undefined;
  return {
    ...(openMessageId ? { openMessageId } : {}),
    ...(source.threadId ?? threadId ? { threadId: source.threadId ?? threadId } : {}),
    ...(epoch !== undefined ? { nativeP2pEpoch: epoch } : {}),
  };
}

type NativeThreadReceiptInput = Pick<SubstituteOwnerFinalInput, 'bot' | 'chatId' | 'target' | 'ownerPolicy'>;

// The outbox can commit before either local write. Repeat both on recovery
// without repeating the POST, even if the topic id still needs a root lookup.
function writeNativeThreadReceipt(
  input: NativeThreadReceiptInput, receipt: SubstituteOwnerFinalReceipt,
  onError: (stage: 'settlement' | 'registration', error: unknown) => void,
): void {
  const source = input.ownerPolicy?.personalBridge?.source;
  const ownerId = input.ownerPolicy?.personalOwner?.openId;
  if (!source?.nativeP2p || input.target.mode !== 'thread' || !ownerId) return;
  for (const id of new Set([receipt.messageId, receipt.openMessageId])) {
    if (!id) continue;
    try { recordNativeP2pSettlement(input.bot.larkAppId, input.chatId, id, config.session.dataDir); }
    catch (error) { onError('settlement', error); }
  }
  // A personal-only receipt stores just message IDs. Rehydrate its epoch from
  // the frozen turn, never from a newer global polling generation.
  const epoch = receipt.nativeP2pEpoch ?? source.nativeP2pEpoch;
  if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 0) {
    // Legacy receipts without a frozen epoch may settle their ids, but must not
    // re-enter a new polling generation. The chat-list discovery fallback remains.
    logger.warn('[personal-substitute] native thread receipt lacks a frozen epoch');
    return;
  }
  try {
    const now = Date.now();
    const registered = new PersonalSubstituteNativeP2pStore(config.session.dataDir).trackThread(
      input.bot.larkAppId, ownerId, epoch,
      { chatId: input.chatId, rootMessageId: input.target.rootMessageId,
        threadId: source.threadId ?? receipt.threadId, lastActivityMs: now }, now);
    // A false result is an epoch/capacity/binding decision, not a transient I/O
    // failure. Never rebind an old reply into a newer polling epoch.
    if (!registered) logger.warn('[personal-substitute] native thread receipt was not registered');
  } catch (error) { onError('registration', error); }
}

function recordNativeThreadReceipt(
  input: NativeThreadReceiptInput, receipt: SubstituteOwnerFinalReceipt,
): void {
  writeNativeThreadReceipt(input, receipt, (stage, _error) => {
    logger.warn(stage === 'settlement'
      ? '[personal-substitute] failed to persist native thread echo settlement'
      : '[personal-substitute] failed to register native thread receipt');
  });
}

/** Run only after the provider receipt is durable. Every production caller
 * reuses the committed receipt to finish local writes without dispatching another
 * POST. Raw local errors deliberately retain that recovery path. */
export function reconcileNativeThreadReceipt(
  input: NativeThreadReceiptInput, receipt: SubstituteOwnerFinalReceipt,
): void {
  writeNativeThreadReceipt(input, receipt, (_stage, error) => { throw error; });
}

export async function sendSubstituteOwnerFinal(input: SubstituteOwnerFinalInput): Promise<SubstituteOwnerFinalReceipt> {
  const source = input.ownerPolicy?.personalBridge?.source;
  const phase = input.phase ?? 'final';
  // outputControl.effect is already the sole receipt authority for guarded worker
  // outputs. Writing a second personal receipt here would leave two commit points
  // whose recovery cannot be joined atomically. Guest sends without effectHooks
  // keep using the independent personal outbox. Native private-bot receipts use
  // the same outbox when no worker effect owns the provider commit.
  const journaledSource = input.ownerPolicy?.personal && source && (input.ownerPolicy.transport === 'platform'
    || (input.ownerPolicy.transport === 'private-bot' && source.nativeP2p && !input.effectHooks));
  const journal = journaledSource && !input.effectHooks
    ? outputDeliveryJournal(config.session.dataDir, input.bot.larkAppId) : undefined;
  const target = JSON.stringify(input.target.mode === 'plain'
    ? ['plain', input.target.chatId] : [input.target.mode, input.target.rootMessageId]);
  // The worker's publication UUID and a guest task ID are replaceable. The
  // authenticated source + phase identify one provider effect and preserve the
  // exact UUID used by legacy versions that wrote both journals.
  const phaseId = (kind: PersonalDeliveryPhase) => personalOwnerDeliveryRequestId(input.bot.larkAppId,
    input.ownerPolicy?.personalOwner?.unionId ?? '', input.chatId, source?.messageId ?? '', kind);
  const requestId = source && journaledSource ? phaseId(phase) : undefined;
  if (requestId) input = { ...input, clientRequestId: requestId };
  const prior = requestId ? journal?.personalDelivery(requestId) : undefined;
  const resume = requestId ? journal?.personalDeliveryResume(requestId) : undefined;
  const receiptRecovery = prior !== undefined;
  assertOwnerSendEnabled(input, input.global, { receiptRecovery });
  const uncertain = (reason: string) => {
    const failure = new SubstituteOwnerSendError(reason);
    failure.uncertain = true;
    logger.error(`[personal-substitute] phase=${phase} delivery=uncertain code=${reason}`);
    return failure;
  };
  if (source && journaledSource && requestId) {
    // Another invocation is still waiting for Feishu. Its receipt is adopted by
    // the caller's next attempt.
    if (resume === 'in_flight') throw new SubstituteOwnerSendError('concurrent_delivery');
    if (prior && resume !== 'retry') {
      if (prior.state === 'attempting') journal?.uncertainPersonalDelivery(requestId, 'interrupted_post');
      if (prior.state !== 'delivered' || !prior.messageId) throw uncertain(prior.reason || 'interrupted_post');
      if (prior.target !== target) throw new SubstituteOwnerSendError('reply_target_mismatch');
      input.assertCurrent?.();
      // This branch returns an existing provider receipt and can never issue a
      // new POST. Keep every live gate except the newly introduced proof field.
      assertOwnerSendEnabled(input, input.readLiveGlobal?.() ?? input.global, { receiptRecovery: true });
      const receipt = {
        messageId: prior.messageId,
        ...nativeThreadReceiptFields(input, prior.openMessageId, undefined, false),
      };
      recordNativeThreadReceipt(input, receipt);
      return receipt;
    }
  }
  let attempted = false;
  // Set only after every pre-provider authority/journal hook has returned. A
  // gateway exception before this point is definitely safe to roll back; after
  // it, delivery is unknown and echo evidence must be retained.
  let providerEffectAuthorized = false;
  const ambiguous = (code: string) => {
    try { journal?.uncertainPersonalDelivery(input.clientRequestId, code); }
    catch { logger.error('[personal-substitute] could not settle uncertain delivery'); }
    return uncertain(code);
  };
  // Every upstream answer after the POST leaves delivery unproven. The recorded
  // uuid and body still make a bounded repeat safe, so only an answer that would
  // not change ends the delivery here; the outer loop owns the other retries.
  const postFailed = (code: string) => {
    const failure = ambiguous(code);
    if (resendableOwnerSendFailure(code)) failure.uncertain = false;
    return failure;
  };
  let nonDeliveryReported = false;
  const reportNotDelivered = (): void => {
    if (nonDeliveryReported) return;
    nonDeliveryReported = true;
    input.effectHooks?.providerRequestNotDelivered();
  };
  const assertDeliveryCurrent = (): void => {
    input.assertCurrent?.();
    assertOwnerSendEnabled(input, input.readLiveGlobal?.() ?? input.global);
  };
  const firstPayload = input.firstRequest?.read();
  /** Nothing has left yet, so a local write that failed is worth another attempt. */
  const persist = <T>(write: () => T): T => {
    try { return write(); }
    catch (error) {
      if (error instanceof Error && error.message.startsWith('output_effect_')) throw error;
      logger.error(`[personal-substitute] could not record the owner request: ${error instanceof Error ? error.message : String(error)}`);
      throw new SubstituteOwnerSendError('local_journal_unavailable');
    }
  };
  const beforeSend = (identity?: OutputProviderRequestIdentity, payload?: OutputProviderPayload): void => {
    try {
      assertDeliveryCurrent();
      input.effectHooks?.beforeProviderEffect();
      if (payload) persist(() => input.firstRequest?.save(payload));
    } catch (error) {
      // Definite pre-send rejection: no provider request has been constructed.
      reportNotDelivered();
      if (error instanceof SubstituteOwnerSendError) throw error;
      throw new SubstituteOwnerSendError('session_not_current');
    }
    // From this point every upstream HTTP status is ambiguous: the provider may
    // have accepted the owner message even when it answers 401/409/429/503.
    if (journal) {
      if (!persist(() => journal.beginPersonalDelivery(input.clientRequestId, input.chatId, phase, target, identity))) {
        throw new SubstituteOwnerSendError('concurrent_delivery');
      }
      attempted = true;
    }
    // Direct Lark user-token senders supply a retry identity. Plugin bridges
    // call this hook without one and keep the journal's strict uncertainty fence.
    input.effectHooks?.providerRequestStarted(identity);
    providerEffectAuthorized = true;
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
        ...(firstPayload ? { firstPayload } : {}),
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
      if (outcome.providerAttempted && source?.nativeP2p) throw postFailed(outcome.code);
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
        ...(firstPayload ? { firstPayload } : {}),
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
      if (outcome.providerAttempted) throw postFailed(outcome.code);
      // A final pre-POST deadline/cancellation fence is definite evidence that
      // no provider effect started. A row an observer already marked uncertain
      // stays, and bounds the repeat of this same request.
      if (attempted) journal?.cancelPersonalDelivery(input.clientRequestId);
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
    const payload = ownerSendPayload(input);
    // The message can come back before the plugin returns its ID. With no fixed
    // signature to recognize, its text is the only proof that it is our answer.
    let echo: ReturnType<typeof notePersonalSubstituteOwnerOutbound>;
    if (input.ownerPolicy?.personal === true) {
      const bridge = input.ownerPolicy.personalBridge;
      try {
        echo = notePersonalSubstituteOwnerOutbound(input.bot.larkAppId, input.clientRequestId, 'text',
          JSON.stringify({ text: payload.text }),
          [input.chatId, bridge?.providerChatId, bridge?.openChatId].filter((id): id is string => !!id),
          input.ownerPolicy.personalOwner);
        // The store's false return is a mandatory no-POST fence, not a warning.
        if (!echo || !commitPersonalSubstituteOwnerOutbound(echo)) throw new Error('echo_evidence_not_committed');
      } catch (error) {
        rollbackPersonalSubstituteOwnerOutbound(echo);
        reportNotDelivered();
        logger.warn(`[substitute] failed to record echo text before plugin send chat=${input.chatId}: ${error instanceof Error ? error.message : String(error)}`);
        throw new SubstituteOwnerSendError('local_journal_unavailable');
      }
    }
    let outcome: Awaited<ReturnType<ImUserBridgeGateway['send']>>;
    try {
      outcome = await gateway.send('lark', payload, {
        enabledPluginIds: resolveEffectivePluginIds(input.bot, input.global),
        ...(input.signal ? { signal: input.signal } : {}),
        // Keep the bridge cancellation signal out of the provider identity slot.
        beforeSend: () => beforeSend(),
      });
    } catch (error) {
      // A rejected authority fence proves that no provider request was made.
      // Beyond the fence, retain the evidence because delivery is unknown.
      if (!providerEffectAuthorized) {
        rollbackPersonalSubstituteOwnerOutbound(echo);
        reportNotDelivered();
      }
      throw error;
    }
    if (!outcome.ok) {
      if (outcome.providerAttempted !== true) {
        rollbackPersonalSubstituteOwnerOutbound(echo);
        reportNotDelivered();
      }
      logger.error(`[substitute] owner send failed code=${outcome.code} plugin=${outcome.pluginId ?? '-'} chat=${input.chatId} session=${input.sessionId}`);
      throw new SubstituteOwnerSendError(outcome.code, outcome.pluginId);
    }
    delivered = { messageId: outcome.result.messageId, pluginId: outcome.pluginId };
    openMessageId = outcome.result.openMessageId;
    logger.info(`[substitute] owner send succeeded plugin=${outcome.pluginId} chat=${input.chatId} session=${input.sessionId} message=${outcome.result.messageId}`);
  }
  if (journal) {
    try { journal.confirmPersonalDelivery(input.clientRequestId, delivered.messageId, openMessageId); }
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
  const receipt = {
    ...delivered,
    ...nativeThreadReceiptFields(input, openMessageId, threadId, true),
  };
  recordNativeThreadReceipt(input, receipt);
  if (receiptFailed) throw postFailed('receipt_persist_failed');
  return receipt;
}

function errorCodeForPlatformFailure(error: unknown): string {
  // Dependency implementations are injectable, but no raw exception message is
  // promoted to a public code: it could contain a URL or credential.
  return error instanceof Error && /aborted|中止/iu.test(error.message) ? 'request_aborted' : 'platform_send_failed';
}
