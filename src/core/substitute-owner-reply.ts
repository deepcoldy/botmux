import type { BotConfig } from '../bot-registry.js';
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
import { DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE } from './personal-substitute-config.js';
import { notePersonalSubstituteOwnerMessageAliases } from '../services/personal-substitute-state-store.js';
import { isSubstituteEnabledForChat } from '../services/substitute-chat-toggle-store.js';
import {
  sendSubstituteOwnerPlatform,
  type SubstituteOwnerPlatformSendDeps,
} from './substitute-owner-platform-send.js';
import { personalSubstituteTransport } from './personal-substitute-config.js';
import { boundOwner } from './guest-governance/identity.js';
import { ownerSendReady, probeLarkCapabilities } from '../platform/lark-capabilities-client.js';
import {
  sendOwnerTextViaPrivateBot,
  type OwnerBotUserDeps,
} from './owner-bot-user-send.js';
import { personalSubstituteNativeP2pOwner } from './personal-substitute-config.js';

export class SubstituteOwnerSendError extends Error {
  readonly code: string;
  readonly pluginId?: string;

  constructor(code: string, pluginId?: string) {
    super(`substitute_owner_send_failed:${code}`);
    this.name = 'SubstituteOwnerSendError';
    this.code = code;
    this.pluginId = pluginId;
  }
}

export interface SubstituteOwnerFinalInput {
  bot: Pick<BotConfig, 'larkAppId' | 'larkAppSecret' | 'plugins' | 'steward' | 'substituteMode' | 'brand' | 'openApiBaseUrl' | 'larkTransport' | 'clientAssertion'>;
  global: Pick<GlobalConfig, 'plugins' | 'personalSubstitute'>;
  sessionId: string;
  chatId: string;
  target: FrozenSessionReplyTarget;
  text: string;
  attachments?: ImUserBridgeAttachment[];
  /** Frozen per-turn authority; old persisted turns without it use legacy config. */
  ownerPolicy?: SubstituteOwnerTurnPolicy;
  clientRequestId: string;
  gateway?: ImUserBridgeGateway;
  /** Injectable platform transport seams; production uses the real grant/HTTP clients. */
  platform?: Partial<SubstituteOwnerPlatformSendDeps> & { probe?: typeof probeLarkCapabilities };
  /** Injectable private-Bot user-token transport; used only by native P2P. */
  privateBot?: OwnerBotUserDeps;
  effectHooks?: OutputProviderEffectHooks;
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
  return {
    platform: 'lark',
    sessionId: input.sessionId,
    chatId: input.chatId,
    scope: target.mode === 'thread' ? 'thread' : 'chat',
    ...(target.mode === 'thread' ? { rootMessageId: target.rootMessageId } : {}),
    ...(target.mode === 'quote' ? { replyToMessageId: target.rootMessageId } : {}),
    text: appendOwnerSendSignature(input.text, substituteOwnerSendSignature(input)),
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

/** Automatic final-answer transport for substitute mode. Plugin selection is
 * entirely capability based; no bridge plugin id is baked into Botmux. */
function assertOwnerSendEnabled(
  input: SubstituteOwnerFinalInput,
  global: Pick<GlobalConfig, 'plugins' | 'personalSubstitute'>,
): void {
  const personal = global.personalSubstitute;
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
    const nativeP2p = input.ownerPolicy.transport === 'private-bot';
    if (nativeP2p) {
      const targets = personal.targets ?? input.bot.substituteMode?.targets ?? [];
      const owner = personalSubstituteNativeP2pOwner({ targets });
      const chatIds = new Set([input.chatId, input.ownerPolicy.personalBridge?.providerChatId,
        input.ownerPolicy.personalBridge?.openChatId].filter((id): id is string => !!id));
      const matches = (configured: readonly string[] | undefined) =>
        configured?.some(chatId => chatIds.has(chatId)) === true;
      if (personal.nativeP2pEnabled !== true || personal.enableDm === false
          || !owner?.openId || owner.openId !== input.ownerPolicy.personalOwner?.openId
          || matches(personal.excludedChats)
          || (personal.chatScope === 'allowlist' && !matches(personal.chats))) {
        throw new SubstituteOwnerSendError('not_enabled');
      }
    } else if (personalSubstituteTransport(personal) !== (input.ownerPolicy.transport ?? 'plugin')) {
      throw new SubstituteOwnerSendError('transport_changed');
    }
    // Platform sends are group-only. A grant can outlive a chat policy edit.
    if (input.ownerPolicy.transport === 'platform') {
      const targets = personal.targets ?? input.bot.substituteMode?.targets ?? [];
      if (personal.tieredAccessEnabled || input.global.personalSubstitute?.tieredAccessEnabled) {
        const owner = input.ownerPolicy.personalOwner;
        if (!personal.tieredAccessEnabled || !input.global.personalSubstitute?.tieredAccessEnabled
            || !owner?.openId || boundOwner(targets) !== owner.openId
            || !owner.unionId || targets[0].unionId !== owner.unionId) {
          throw new SubstituteOwnerSendError('owner_identity_unavailable');
        }
      }
      const bridge = input.ownerPolicy.personalBridge;
      const chatIds = new Set([input.chatId, bridge?.providerChatId, bridge?.openChatId]
        .filter((id): id is string => typeof id === 'string' && id.length > 0));
      const matches = (configured: readonly string[] | undefined) =>
        configured?.some(chatId => chatIds.has(chatId)) === true;
      for (const chatId of chatIds) {
        if (personal.enableGroup === false || !isSubstituteEnabledForChat(input.bot.larkAppId, chatId)
            || matches(personal.excludedChats)
            || (personal.chatScope === 'allowlist' && !matches(personal.chats))) {
          throw new SubstituteOwnerSendError('not_enabled');
        }
      }
      if (input.ownerPolicy.ownerCommand) {
        if ((!personal.tieredAccessEnabled && personal.readOnlyTools === false) || personal.ownerCommandEnabled === false || !matches(personal.ownerCommandChats)
            || personal.ignoreMentionsBetweenTargets === true
            || targets.length !== 1 || !targets[0].openId || targets[0].appId
            || personal.ignoredSenderOpenIds?.includes(targets[0].openId)
            || targets[0].openId !== input.ownerPolicy.personalOwner?.openId) {
          throw new SubstituteOwnerSendError('not_enabled');
        }
      }
    }
  } else {
    if (input.bot.substituteMode?.replyAsOwner !== true) throw new SubstituteOwnerSendError('not_enabled');
    if (personal?.enabled === true && personal.targetBotAppId
        && input.bot.larkAppId !== personal.targetBotAppId) {
      throw new SubstituteOwnerSendError('not_enabled');
    }
  }
}

export async function sendSubstituteOwnerFinal(input: SubstituteOwnerFinalInput): Promise<{ messageId: string; pluginId?: string }> {
  assertOwnerSendEnabled(input, input.global);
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
    // Direct Lark user-token senders supply a retry identity. Plugin bridges
    // call this hook without one and keep the journal's strict uncertainty fence.
    input.effectHooks?.providerRequestStarted(identity);
  };

  let delivered: { messageId: string; pluginId?: string };
  let messageIds: string[];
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
        ...(input.signal ? { signal: input.signal } : {}),
      }, input.privateBot);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('output_effect_')) throw error;
      reportNotDelivered();
      throw error instanceof SubstituteOwnerSendError
        ? error
        : new SubstituteOwnerSendError('private_bot_send_failed');
    }
    if (!outcome.ok) {
      if (!outcome.providerAttempted) reportNotDelivered();
      logger.error(`[substitute] private Bot owner send failed code=${outcome.code} chat=${input.chatId} session=${input.sessionId}`);
      throw new SubstituteOwnerSendError(outcome.code);
    }
    delivered = { messageId: outcome.messageId };
    messageIds = [outcome.messageId];
    logger.info(`[substitute] private Bot owner send succeeded chat=${input.chatId} session=${input.sessionId} message=${outcome.messageId}`);
  } else if (input.ownerPolicy?.personal === true && (input.ownerPolicy.transport ?? 'plugin') === 'platform') {
    let outcome: Awaited<ReturnType<typeof sendSubstituteOwnerPlatform>>;
    try {
      // An outbox reply can outlive the authorization checked on save. Probe
      // the frozen owner, then still require the exact scoped grant below.
      if (input.global.personalSubstitute?.tieredAccessEnabled) {
        assertDeliveryCurrent();
        const transport = input.bot.larkTransport;
        const probe = await (input.platform?.probe ?? probeLarkCapabilities)({
          unionId: input.ownerPolicy.personalOwner!.unionId,
        }, {
          ...(transport?.mode === 'hosted' ? { platformUrl: transport.platformUrl } : {}),
          signal: input.signal,
        });
        if (!ownerSendReady(probe)) {
          throw new SubstituteOwnerSendError(probe.reason ? 'platform_unavailable' : 'owner_not_authorized');
        }
      }
      outcome = await sendSubstituteOwnerPlatform({
        bot: input.bot,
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
      reportNotDelivered();
      throw error instanceof SubstituteOwnerSendError
        ? error
        : new SubstituteOwnerSendError(errorCodeForPlatformFailure(error));
    }
    if (!outcome.ok) {
      if (!outcome.providerAttempted) reportNotDelivered();
      logger.error(`[substitute] platform owner send failed code=${outcome.code} chat=${input.chatId} session=${input.sessionId}`);
      throw new SubstituteOwnerSendError(outcome.code);
    }
    delivered = { messageId: outcome.messageId };
    messageIds = [outcome.messageId];
    logger.info(`[substitute] platform owner send succeeded chat=${input.chatId} session=${input.sessionId} message=${outcome.messageId}`);
  } else {
    const gateway = input.gateway ?? createImUserBridgeGateway();
    const outcome = await gateway.send('lark', ownerSendPayload(input), {
      enabledPluginIds: resolveEffectivePluginIds(input.bot, input.global),
      ...(input.signal ? { signal: input.signal } : {}),
      beforeSend,
    });
    if (!outcome.ok) {
      if (outcome.providerAttempted !== true) reportNotDelivered();
      logger.error(`[substitute] owner send failed code=${outcome.code} plugin=${outcome.pluginId ?? '-'} chat=${input.chatId} session=${input.sessionId}`);
      throw new SubstituteOwnerSendError(outcome.code, outcome.pluginId);
    }
    delivered = { messageId: outcome.result.messageId, pluginId: outcome.pluginId };
    messageIds = [...new Set([outcome.result.messageId, outcome.result.openMessageId]
      .filter((messageId): messageId is string => !!messageId))];
    logger.info(`[substitute] owner send succeeded plugin=${outcome.pluginId} chat=${input.chatId} session=${input.sessionId} message=${outcome.result.messageId}`);
  }
  if (input.ownerPolicy?.personal === true) {
    try {
      const chatIds = [...new Set([
        input.chatId,
        input.ownerPolicy.personalBridge?.providerChatId,
        input.ownerPolicy.personalBridge?.openChatId,
      ].filter((chatId): chatId is string => !!chatId))];
      notePersonalSubstituteOwnerMessageAliases(input.bot.larkAppId, chatIds, messageIds, Date.now(), input.clientRequestId);
    } catch (error) {
      // The provider has already accepted the message; never turn a bookkeeping
      // failure into an ambiguous retry that could duplicate the owner answer.
      logger.warn(`[personal-substitute] failed to persist echo evidence chat=${input.chatId} message=${delivered.messageId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return delivered;
}

function errorCodeForPlatformFailure(error: unknown): string {
  // Dependency implementations are injectable, but no raw exception message is
  // promoted to a public code: it could contain a URL or credential.
  return error instanceof Error && /aborted|中止/iu.test(error.message) ? 'request_aborted' : 'platform_send_failed';
}
