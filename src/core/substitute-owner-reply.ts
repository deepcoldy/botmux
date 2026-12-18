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

/** Automatic final-answer transport for substitute mode. Plugin selection is
 * entirely capability based; no bridge plugin id is baked into Botmux. */
export async function sendSubstituteOwnerFinal(input: {
  bot: Pick<BotConfig, 'plugins' | 'steward' | 'substituteMode'>;
  global: Pick<GlobalConfig, 'plugins'>;
  sessionId: string;
  chatId: string;
  target: FrozenSessionReplyTarget;
  text: string;
  clientRequestId: string;
  gateway?: ImUserBridgeGateway;
  effectHooks?: OutputProviderEffectHooks;
  assertCurrent?: () => void;
  signal?: AbortSignal;
}): Promise<{ messageId: string; pluginId: string }> {
  const mode = input.bot.substituteMode;
  if (mode?.replyAsOwner !== true) throw new SubstituteOwnerSendError('not_enabled');
  const gateway = input.gateway ?? createImUserBridgeGateway();
  // A substitute-specific signature overrides the steward default. There is
  // exactly one append layer, so either a matching steward default or an
  // already-present trailing substitute signature remains idempotent.
  const signature = mode.ownerSendSignature ?? input.bot.steward?.ownerSendSignature;
  const text = appendOwnerSendSignature(input.text, signature);
  const target = input.target;
  input.effectHooks?.providerRequestStarted();
  const outcome = await gateway.send('lark', {
    platform: 'lark',
    sessionId: input.sessionId,
    chatId: input.chatId,
    scope: target.mode === 'thread' ? 'thread' : 'chat',
    ...(target.mode === 'thread' ? { rootMessageId: target.rootMessageId } : {}),
    ...(target.mode === 'quote' ? { replyToMessageId: target.rootMessageId } : {}),
    text,
    editorType: 'simple',
    clientRequestId: input.clientRequestId,
  }, {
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
    },
  });
  if (!outcome.ok) {
    // These statuses are returned before any accepted downstream send. Timeouts
    // and transport/5xx ambiguity remain attempting so recovery cannot duplicate
    // an owner message whose provider outcome is unknown.
    if ([400, 404, 409, 413, 422, 429, 503].includes(outcome.status)) {
      input.effectHooks?.providerRequestNotDelivered();
    }
    logger.error(`[substitute] owner send failed code=${outcome.code} plugin=${outcome.pluginId ?? '-'} chat=${input.chatId} session=${input.sessionId}`);
    throw new SubstituteOwnerSendError(outcome.code, outcome.pluginId);
  }
  logger.info(`[substitute] owner send succeeded plugin=${outcome.pluginId} chat=${input.chatId} session=${input.sessionId} message=${outcome.result.messageId}`);
  return { messageId: outcome.result.messageId, pluginId: outcome.pluginId };
}
