import type { BotConfig } from '../bot-registry.js';
import type { GlobalConfig } from '../global-config.js';
import type { FrozenSessionReplyTarget } from '../types.js';
import { appendOwnerSendSignature } from './owner-send-signature.js';
import { resolveEffectivePluginIds } from './plugins/effective.js';
import {
  createImUserBridgeGateway,
  type ImUserBridgeGateway,
} from './plugins/im-user-bridge/gateway.js';
import { logger } from '../utils/logger.js';
import type { OutputProviderEffectHooks } from '../services/output-delivery-journal.js';
import { PLUGIN_IM_USER_BRIDGE_REQUEST_MAX_BYTES, type ImUserBridgeAttachment, type ImUserBridgeSendRequest } from './plugins/im-user-bridge/protocol.js';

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
  bot: Pick<BotConfig, 'plugins' | 'steward' | 'substituteMode'>;
  global: Pick<GlobalConfig, 'plugins'>;
  sessionId: string;
  chatId: string;
  target: FrozenSessionReplyTarget;
  text: string;
  attachments?: ImUserBridgeAttachment[];
  clientRequestId: string;
  gateway?: ImUserBridgeGateway;
  effectHooks?: OutputProviderEffectHooks;
  assertCurrent?: () => void;
  signal?: AbortSignal;
}

function ownerSendPayload(input: SubstituteOwnerFinalInput): ImUserBridgeSendRequest {
  const mode = input.bot.substituteMode;
  // A substitute-specific signature overrides the steward default. There is
  // exactly one append layer, so either a matching steward default or an
  // already-present trailing substitute signature remains idempotent.
  const signature = mode?.ownerSendSignature ?? input.bot.steward?.ownerSendSignature;
  const target = input.target;
  return {
    platform: 'lark',
    sessionId: input.sessionId,
    chatId: input.chatId,
    scope: target.mode === 'thread' ? 'thread' : 'chat',
    ...(target.mode === 'thread' ? { rootMessageId: target.rootMessageId } : {}),
    ...(target.mode === 'quote' ? { replyToMessageId: target.rootMessageId } : {}),
    text: appendOwnerSendSignature(input.text, signature),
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
export async function sendSubstituteOwnerFinal(input: SubstituteOwnerFinalInput): Promise<{ messageId: string; pluginId: string }> {
  const mode = input.bot.substituteMode;
  if (mode?.replyAsOwner !== true) throw new SubstituteOwnerSendError('not_enabled');
  const gateway = input.gateway ?? createImUserBridgeGateway();
  const outcome = await gateway.send('lark', ownerSendPayload(input), {
    enabledPluginIds: resolveEffectivePluginIds(input.bot, input.global),
    ...(input.signal ? { signal: input.signal } : {}),
    beforeSend: () => {
      try {
        input.assertCurrent?.();
        input.effectHooks?.beforeProviderEffect();
      } catch {
        // The gateway invokes this fence before constructing /send, so this is
        // definite non-delivery rather than an uncertain provider attempt.
        input.effectHooks?.providerRequestNotDelivered();
        throw new SubstituteOwnerSendError('session_not_current');
      }
      // From this point every upstream HTTP status is ambiguous: the plugin may
      // have accepted the owner message even when it answers 401/409/429/503.
      // Only pre-send failures below may clear the durable attempting record.
      input.effectHooks?.providerRequestStarted();
    },
  });
  if (!outcome.ok) {
    if (outcome.providerAttempted !== true) input.effectHooks?.providerRequestNotDelivered();
    logger.error(`[substitute] owner send failed code=${outcome.code} plugin=${outcome.pluginId ?? '-'} chat=${input.chatId} session=${input.sessionId}`);
    throw new SubstituteOwnerSendError(outcome.code, outcome.pluginId);
  }
  logger.info(`[substitute] owner send succeeded plugin=${outcome.pluginId} chat=${input.chatId} session=${input.sessionId} message=${outcome.result.messageId}`);
  return { messageId: outcome.result.messageId, pluginId: outcome.pluginId };
}
